/**
 * 基于 `vscode.workspace.fs` 的文件读取, 以及变量索引用的样式文件来源。
 *
 * 安全约束:
 * - 只读取工作区文件夹内部的文件, 拒绝绝对路径与向上跳出工作区的相对路径;
 * - 只读取允许的扩展名;
 * - 未受信任工作区直接返回不受信任, 由调用方降级为"只解析当前文档"。
 */
import * as vscode from "vscode";

import type { FileReader, StyleFileEvent, StyleFileSource } from "./types.js";
import { DEFAULT_MAX_FILE_LENGTH } from "./workspace-variable-index.js";

/**
 * 允许读取的样式扩展名。
 *
 * 不含 `.styl`: Stylus 不解析变量 (方案 D3), 因此没有可索引的定义 —— `.styl` 文件里的
 * 颜色本身照旧识别, 那走的是扫描而不是这里的文件读取。
 */
const ALLOWED_EXTENSIONS: readonly string[] = Object.freeze([".css", ".scss", ".sass", ".less"]);

function hasAllowedExtension(path: string): boolean {
	const lower = path.toLowerCase();
	return ALLOWED_EXTENSIONS.some(extension => lower.endsWith(extension));
}

function isInsideWorkspace(uri: vscode.Uri): boolean {
	const folder = vscode.workspace.getWorkspaceFolder(uri);
	if (!folder) return false;
	const base = folder.uri.toString();
	const target = uri.toString();
	return target === base || target.startsWith(base.endsWith("/") ? base : `${base}/`);
}

function isEligible(uri: vscode.Uri): boolean {
	return isInsideWorkspace(uri) && hasAllowedExtension(uri.path) && !isInExcludedDir(uri);
}

async function readLocalFile(uri: vscode.Uri, maxBytes: number): Promise<Uint8Array | undefined> {
	const fs = process.getBuiltinModule("node:fs/promises");
	const path = process.getBuiltinModule("node:path");
	const constants = process.getBuiltinModule("node:fs").constants;
	const folder = vscode.workspace.getWorkspaceFolder(uri);
	if (!folder) return undefined;
	const root = await fs.realpath(folder.uri.fsPath);
	const target = await fs.realpath(uri.fsPath);
	const relative = path.relative(root, target);
	if (
		!relative ||
		relative === ".." ||
		relative.startsWith(`..${path.sep}`) ||
		path.isAbsolute(relative) ||
		relative.split(path.sep).some(segment => EXCLUDED_DIRS.includes(segment))
	)
		return undefined;
	const file = await fs.open(
		target,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
	);
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.size > maxBytes) return undefined;
		if ((await fs.realpath(uri.fsPath)) !== target) return undefined;
		const current = await fs.stat(target);
		if (current.dev !== stat.dev || current.ino !== stat.ino) return undefined;
		const bytes = new Uint8Array(stat.size + 1);
		let total = 0;
		while (total < bytes.length) {
			const { bytesRead } = await file.read(bytes, total, bytes.length - total, total);
			if (bytesRead === 0) return bytes.subarray(0, total);
			total += bytesRead;
		}
		// 文件在获取大小后发生增长时, 丢弃部分读取结果。
		return undefined;
	} finally {
		await file.close();
	}
}

async function readProviderFile(
	uri: vscode.Uri,
	maxBytes: number
): Promise<Uint8Array | undefined> {
	const stat = await vscode.workspace.fs.stat(uri);
	if (!(stat.type & vscode.FileType.File) || stat.size > maxBytes) return undefined;
	const folder = vscode.workspace.getWorkspaceFolder(uri);
	if (!folder || stat.type & vscode.FileType.SymbolicLink) return undefined;
	let parent = uri.with({ path: dirname(uri.path) });
	while (parent.path !== folder.uri.path) {
		const info = await vscode.workspace.fs.stat(parent);
		if (!(info.type & vscode.FileType.Directory) || info.type & vscode.FileType.SymbolicLink)
			return undefined;
		const next = dirname(parent.path);
		if (next === parent.path) return undefined;
		parent = parent.with({ path: next });
	}
	const bytes = await vscode.workspace.fs.readFile(uri);
	return bytes.length <= maxBytes ? bytes : undefined;
}

/** `a/b/c.scss` + `../d` → `a/d`; 结果仍需通过工作区检查。 */
function joinPath(fromUri: vscode.Uri, specifier: string): vscode.Uri {
	return vscode.Uri.joinPath(fromUri.with({ path: dirname(fromUri.path) }), specifier);
}

function dirname(path: string): string {
	const index = path.lastIndexOf("/");
	return index <= 0 ? "/" : path.slice(0, index);
}

function basename(path: string): string {
	const index = path.lastIndexOf("/");
	return index < 0 ? path : path.slice(index + 1);
}

/** Sass 的 partial 与省略扩展名规则。 */
function candidatesFor(uri: vscode.Uri): vscode.Uri[] {
	const path = uri.path;
	if (hasAllowedExtension(path)) return [uri];
	const name = basename(path);
	const dir = dirname(path);
	const out: vscode.Uri[] = [];
	for (const extension of ALLOWED_EXTENSIONS) {
		out.push(uri.with({ path: `${path}${extension}` }));
		out.push(uri.with({ path: `${dir}/_${name}${extension}` }));
	}
	return out;
}

export function createWorkspaceFileReader(): FileReader {
	return {
		isTrusted(): boolean {
			return vscode.workspace.isTrusted;
		},

		resolveImport(
			fromUri: string,
			specifier: string,
			includePaths: readonly string[]
		): string[] {
			// 绝对路径与协议形式的 specifier 一律拒绝。
			if (specifier.startsWith("/") || /^[a-z]+:\/\//i.test(specifier)) return [];
			if (specifier.startsWith("~")) return [];

			let base: vscode.Uri;
			try {
				base = vscode.Uri.parse(fromUri, true);
			} catch {
				return [];
			}

			const roots: vscode.Uri[] = [base];
			const folder = vscode.workspace.getWorkspaceFolder(base);
			if (folder) {
				for (const includePath of includePaths) {
					// 只接受工作区相对路径。
					if (includePath.startsWith("/") || includePath.includes("..")) continue;
					roots.push(vscode.Uri.joinPath(folder.uri, includePath, "placeholder"));
				}
			}

			const out: string[] = [];
			for (const root of roots) {
				const resolved = joinPath(root, specifier);
				for (const candidate of candidatesFor(resolved)) {
					if (!isEligible(candidate)) continue;
					out.push(candidate.toString());
				}
			}
			return out;
		},

		async read(uri: string, maxLength = DEFAULT_MAX_FILE_LENGTH): Promise<string | undefined> {
			if (!vscode.workspace.isTrusted) return undefined;
			let parsed: vscode.Uri;
			try {
				parsed = vscode.Uri.parse(uri, true);
			} catch {
				return undefined;
			}
			if (!isEligible(parsed)) return undefined;
			try {
				const maxBytes = maxLength * 3 + 3;
				const bytes =
					parsed.scheme === "file" &&
					typeof process !== "undefined" &&
					typeof process.getBuiltinModule === "function"
						? await readLocalFile(parsed, maxBytes)
						: await readProviderFile(parsed, maxBytes);
				return bytes && new TextDecoder().decode(bytes);
			} catch {
				// 文件不存在或不可读: 交给调用方按 candidate 列表继续尝试。
				return undefined;
			}
		},
	};
}

/**
 * 变量索引不该扫的目录。
 *
 * 用固定排除而不是读 `files.exclude`: 后者是编辑器的显示设置, 用户可能只是不想在
 * 资源管理器里看到某个目录, 与"这里的变量定义算不算数"无关。
 */
const EXCLUDED_DIRS: readonly string[] = Object.freeze([
	"node_modules",
	"dist",
	"out",
	"build",
	"coverage",
	".git",
	".next",
	".nuxt",
	".svelte-kit",
]);

const INDEX_EXCLUDE = `**/{${EXCLUDED_DIRS.join(",")}}/**`;

/** 仅检查工作区内的目录段, 避免工作区外同名祖先目录屏蔽全部 watcher 事件。 */
function isInExcludedDir(uri: vscode.Uri): boolean {
	const folder = vscode.workspace.getWorkspaceFolder(uri);
	if (!folder) return false;
	const base = folder.uri.path.replace(/\/$/, "");
	const relativePath = uri.path.slice(base.length + 1);
	return relativePath.split("/").some(segment => EXCLUDED_DIRS.includes(segment));
}

/**
 * 变量索引的样式文件来源。
 *
 * `list` 逐 glob 调 `findFiles` 再合并去重: `findFiles` 只接受单个 GlobPattern,
 * 而 `variables.lookupGlobs` 是一个列表。多要一个名额 (`maxFiles + 1`) 用来判断是否被截断。
 */
export function createStyleFileSource(): StyleFileSource {
	const reader = createWorkspaceFileReader();

	return {
		async list(globs, maxFiles, rootUri) {
			const uris = new Set<string>();
			let truncated = false;
			for (const glob of globs) {
				if (uris.size >= maxFiles) {
					truncated = true;
					break;
				}
				const pattern = rootUri
					? new vscode.RelativePattern(vscode.Uri.parse(rootUri), glob)
					: glob;
				const found = await vscode.workspace.findFiles(
					pattern,
					INDEX_EXCLUDE,
					maxFiles + 1
				);
				if (found.length > maxFiles) truncated = true;
				for (const uri of found) {
					if (!isEligible(uri) || uris.has(uri.toString())) continue;
					if (uris.size >= maxFiles) {
						truncated = true;
						break;
					}
					uris.add(uri.toString());
				}
			}
			return { uris: [...uris], truncated };
		},

		read: reader.read,

		isEligible(uri) {
			const parsed = vscode.Uri.parse(uri);
			return parsed.scheme === "untitled" || isEligible(parsed);
		},

		resolveImport(fromUri, specifier) {
			// 发现范围由 glob 负责, 这里只做"明确写了 @import 却不在 glob 里"的补充,
			// 因此不需要额外的搜索根。
			return reader.resolveImport(fromUri, specifier, []);
		},

		watch(globs, listener, rootUri) {
			const root = rootUri ? vscode.Uri.parse(rootUri) : undefined;
			return watchPatterns(
				globs.map(glob => (root ? new vscode.RelativePattern(root, glob) : glob)),
				listener
			);
		},

		watchImports(uris, listener) {
			const targets = new Set(uris);
			return watchPatterns(["**/*"], event => {
				if (targets.has(event.uri)) listener(event);
			});
		},
	};
}

function watchPatterns(
	patterns: readonly vscode.GlobPattern[],
	listener: (event: StyleFileEvent) => void
): () => void {
	const disposables: vscode.Disposable[] = [];
	const emit = (uri: vscode.Uri, kind: StyleFileEvent["kind"]): void => {
		if (isEligible(uri)) listener({ uri: uri.toString(), kind });
	};
	for (const pattern of patterns) {
		const watcher = vscode.workspace.createFileSystemWatcher(pattern);
		disposables.push(
			watcher,
			watcher.onDidCreate(uri => emit(uri, "upsert")),
			watcher.onDidChange(uri => emit(uri, "upsert")),
			watcher.onDidDelete(uri => emit(uri, "delete"))
		);
	}
	return () => disposables.forEach(disposable => disposable.dispose());
}

export { ALLOWED_EXTENSIONS };
