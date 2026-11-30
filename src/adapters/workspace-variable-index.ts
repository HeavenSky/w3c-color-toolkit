/** 工作区颜色变量索引。磁盘发现、导入补充和打开文档分别维护其成员资格。 */
import { collectStylesheet, type CollectedStylesheet } from "./variable-definitions.js";
import { emptySymbols } from "./variable-resolver.js";
import type {
	StyleFileEvent,
	StyleFileSource,
	VariableDefinition,
	VariableSymbols,
} from "./types.js";

/** 索引文件的扩展名 → languageId。Stylus 不解析变量 (方案 D3), 因此不在表内。 */
const LANGUAGE_BY_EXTENSION: ReadonlyMap<string, string> = new Map([
	[".css", "css"],
	[".scss", "scss"],
	[".sass", "sass"],
	[".less", "less"],
]);

/** 单文件长度上限 (UTF-16 码元); 超过即跳过, 避免一个巨型产物拖垮索引。 */
export const DEFAULT_MAX_FILE_LENGTH = 512 * 1024;

/** 默认发现范围; 方案 U5 会把它做成 `advanced.variables.lookupGlobs`。 */
export const DEFAULT_LOOKUP_GLOBS: readonly string[] = ["**/*.{css,scss,sass,less}"];

/** 默认索引文件数上限; 方案 U5 会把它做成 `advanced.variables.maxIndexedFiles`。 */
export const DEFAULT_MAX_INDEXED_FILES = 2000;

/** `@import` 补充路径的展开轮数上限; 每轮把上一轮新发现文件的导入再解析一次。 */
const MAX_IMPORT_ROUNDS = 8;

export interface VariableIndexOptions {
	readonly lookupGlobs: readonly string[];
	readonly maxIndexedFiles: number;
	readonly maxFileLength?: number;
	readonly folders?: readonly VariableIndexFolder[];
}

export interface VariableIndexStats {
	/** 实际进入索引的文件数。 */
	readonly files: number;
	/** 收集到的定义总数。 */
	readonly definitions: number;
	/** 解析失败被跳过的文件 uri。 */
	readonly failed: readonly string[];
	/** 因超长被跳过的文件 uri。 */
	readonly skipped: readonly string[];
	/** 命中 `maxIndexedFiles` 上限而未能全部索引。 */
	readonly truncated: boolean;
}

/** uri 的扩展名对应的 languageId; 不是可索引的样式文件时返回 undefined。 */
export function languageIdForUri(uri: string): string | undefined {
	const lower = uri.toLowerCase();
	for (const [extension, languageId] of LANGUAGE_BY_EXTENSION) {
		if (lower.endsWith(extension)) return languageId;
	}
	return undefined;
}

export interface VariableIndexFolder {
	readonly uri: string;
	readonly lookupGlobs: readonly string[];
	readonly maxIndexedFiles: number;
}

export interface VariableIndexChange {
	readonly names: ReadonlySet<string>;
	readonly profiles: boolean;
}

export class WorkspaceVariableIndex {
	private readonly files = new Map<string, CollectedStylesheet>();
	private readonly open = new Set<string>();
	private readonly discovered = new Set<string>();
	private readonly imports = new Set<string>();
	private readonly reads = new Map<string, object>();
	private readonly deletedDuringBuild = new Set<string>();
	private readonly listeners = new Set<(change: VariableIndexChange) => void>();
	private symbolsCache: VariableSymbols | undefined;
	private version = 0;
	private generation = 0;
	private importRevision = 0;
	private building = false;
	private disposed = false;
	private truncated = false;
	private readonly failed = new Set<string>();
	private readonly skipped = new Set<string>();
	private unwatch: (() => void) | undefined;
	private unwatchImports: (() => void) | undefined;

	constructor(
		private readonly source: StyleFileSource,
		private options: VariableIndexOptions
	) {}

	symbols(): VariableSymbols {
		return (this.symbolsCache ??= this.buildSymbols());
	}

	get stats(): VariableIndexStats {
		let definitions = 0;
		for (const collected of this.files.values()) definitions += collected.definitions.length;
		return {
			files: this.files.size,
			definitions,
			failed: [...this.failed],
			skipped: [...this.skipped],
			truncated: this.truncated,
		};
	}

	onDidChange(listener: (change: VariableIndexChange) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private get scopes() {
		return this.options.folders?.length ? this.options.folders : [this.options];
	}

	private folderOf(uri: string): VariableIndexFolder | undefined {
		return this.options.folders?.reduce<VariableIndexFolder | undefined>(
			(best, folder) =>
				uri.startsWith(folder.uri.replace(/\/$/, "") + "/") &&
				(!best || folder.uri.length > best.uri.length)
					? folder
					: best,
			undefined
		);
	}

	private hasCapacity(uri: string): boolean {
		if (this.files.has(uri)) return true;
		const folder = this.folderOf(uri);
		const limit = folder?.maxIndexedFiles ?? this.options.maxIndexedFiles;
		const count = this.options.folders?.length
			? [...this.files.keys()].filter(candidate => this.folderOf(candidate) === folder).length
			: this.files.size;
		if (count < limit) return true;
		this.truncated = true;
		return false;
	}

	async build(): Promise<void> {
		const generation = ++this.generation;
		this.importRevision += 1;
		this.building = true;
		this.deletedDuringBuild.clear();
		this.reads.clear();
		this.discovered.clear();
		this.updateImportWatch(new Set());
		this.truncated = false;
		const openCounts = new Map<VariableIndexFolder | undefined, number>();
		for (const uri of this.files.keys()) {
			if (!this.open.has(uri)) this.setFile(uri, undefined);
		}
		for (const uri of this.open) {
			const folder = this.folderOf(uri);
			const count = openCounts.get(folder) ?? 0;
			const limit = folder?.maxIndexedFiles ?? this.options.maxIndexedFiles;
			if (!this.eligible(uri) || count >= limit) {
				this.truncated ||= count >= limit;
				this.open.delete(uri);
				this.setFile(uri, undefined);
			} else {
				openCounts.set(folder, count + 1);
			}
		}
		this.failed.clear();
		this.skipped.clear();

		try {
			for (const scope of this.scopes) {
				const listed =
					"uri" in scope
						? await this.source.list(
								scope.lookupGlobs,
								scope.maxIndexedFiles,
								scope.uri
							)
						: await this.source.list(scope.lookupGlobs, scope.maxIndexedFiles);
				if (!this.isCurrent(generation)) return;
				this.truncated ||= listed.truncated;
				for (const uri of listed.uris) {
					if (!this.isCurrent(generation)) return;
					if (
						this.deletedDuringBuild.has(uri) ||
						!this.eligible(uri) ||
						("uri" in scope && this.folderOf(uri) !== scope)
					)
						continue;
					this.discovered.add(uri);
					await this.indexFile(uri, () => this.isCurrent(generation));
				}
			}
		} finally {
			if (this.isCurrent(generation)) {
				this.building = false;
				this.deletedDuringBuild.clear();
			}
		}
		if (this.isCurrent(generation)) await this.followImports();
	}

	startWatching(): () => void {
		this.unwatch?.();
		const stops = this.scopes.map(scope => {
			const listener = (event: StyleFileEvent) => {
				void this.applyEvent(event, true);
			};
			return "uri" in scope
				? this.source.watch(scope.lookupGlobs, listener, scope.uri)
				: this.source.watch(scope.lookupGlobs, listener);
		});
		const unwatch = () => stops.forEach(stop => stop());
		this.unwatch = unwatch;
		return () => {
			if (this.unwatch !== unwatch) return;
			this.unwatch = undefined;
			unwatch();
		};
	}

	upsert(uri: string, languageId: string, text: string): void {
		if (!this.eligible(uri)) {
			this.remove(uri);
			return;
		}
		if (!this.hasCapacity(uri)) return;
		this.open.add(uri);
		this.reads.delete(uri);
		const importsChanged = this.collect(uri, languageId, text);
		if (importsChanged && !this.building) void this.followImports();
	}

	async refreshFromDisk(uri: string): Promise<void> {
		this.open.delete(uri);
		if (!this.discovered.has(uri) && !this.imports.has(uri)) {
			this.reads.delete(uri);
			if (this.setFile(uri, undefined) && !this.building) await this.followImports();
			return;
		}
		const generation = this.generation;
		await this.indexFile(uri, () => this.isCurrent(generation));
		if (this.isCurrent(generation) && !this.building) await this.followImports();
	}

	async reconfigure(options: VariableIndexOptions): Promise<void> {
		this.options = options;
		this.startWatching();
		await this.build();
	}

	remove(uri: string): void {
		if (this.building) this.deletedDuringBuild.add(uri);
		this.open.delete(uri);
		this.discovered.delete(uri);
		this.reads.delete(uri);
		if (this.setFile(uri, undefined) && !this.building) void this.followImports();
	}

	dispose(): void {
		this.disposed = true;
		this.unwatch?.();
		this.unwatchImports?.();
		this.listeners.clear();
		this.files.clear();
		this.open.clear();
		this.discovered.clear();
		this.imports.clear();
		this.reads.clear();
		this.symbolsCache = undefined;
	}

	private eligible(uri: string): boolean {
		return !this.disposed && (this.source.isEligible?.(uri) ?? true);
	}

	private isCurrent(generation: number): boolean {
		return !this.disposed && this.generation === generation;
	}

	private async applyEvent(event: StyleFileEvent, fromGlob: boolean): Promise<void> {
		const { uri, kind } = event;
		if (!this.eligible(uri)) return;
		if (fromGlob && kind === "upsert") {
			this.deletedDuringBuild.delete(uri);
			if (this.hasCapacity(uri)) this.discovered.add(uri);
		}
		if (kind === "delete") {
			if (this.building) this.deletedDuringBuild.add(uri);
			this.discovered.delete(uri);
			this.reads.delete(uri);
			if (!this.open.has(uri)) this.setFile(uri, undefined);
		} else {
			const generation = this.generation;
			await this.indexFile(uri, () => this.isCurrent(generation));
			if (!this.isCurrent(generation)) return;
		}
		if (!this.building) await this.followImports();
	}

	private async indexFile(uri: string, isCurrent: () => boolean): Promise<void> {
		const languageId = languageIdForUri(uri);
		if (!languageId || !this.eligible(uri) || this.open.has(uri) || !this.hasCapacity(uri))
			return;
		const read = {};
		this.reads.set(uri, read);
		let text: string | undefined;
		let latest: boolean;
		try {
			text = await this.source.read(
				uri,
				this.options.maxFileLength ?? DEFAULT_MAX_FILE_LENGTH
			);
		} finally {
			latest = this.reads.get(uri) === read;
			if (latest) this.reads.delete(uri);
		}
		if (!latest || !isCurrent() || this.open.has(uri) || !this.eligible(uri)) return;
		if (text === undefined) this.setFile(uri, undefined);
		else if (this.hasCapacity(uri)) this.collect(uri, languageId, text);
	}

	private collect(uri: string, languageId: string, text: string): boolean {
		if (text.length > (this.options.maxFileLength ?? DEFAULT_MAX_FILE_LENGTH)) {
			const importsChanged = this.setFile(uri, undefined);
			this.skipped.add(uri);
			return importsChanged;
		}
		return this.setFile(uri, collectStylesheet({ uri, languageId, getText: () => text }));
	}

	private setFile(uri: string, next: CollectedStylesheet | undefined): boolean {
		const previous = this.files.get(uri);
		if (next) this.files.set(uri, next);
		else this.files.delete(uri);
		this.skipped.delete(uri);
		if (next?.failed) this.failed.add(uri);
		else this.failed.delete(uri);
		const previousDefinitions = previous?.definitions ?? [];
		const nextDefinitions = next?.definitions ?? [];
		const profiles =
			JSON.stringify(previous?.colorProfileFallbacks ?? []) !==
			JSON.stringify(next?.colorProfileFallbacks ?? []);
		const names = new Set<string>();
		if (JSON.stringify(previousDefinitions) !== JSON.stringify(nextDefinitions)) {
			for (const definition of [...previousDefinitions, ...nextDefinitions])
				names.add(definition.name);
		}
		if (names.size > 0 || profiles) {
			this.symbolsCache = undefined;
			this.version += 1;
			for (const listener of this.listeners) listener({ names, profiles });
		}
		return JSON.stringify(previous?.imports ?? []) !== JSON.stringify(next?.imports ?? []);
	}

	private async followImports(recheckCapacity = true): Promise<void> {
		const revision = ++this.importRevision;
		const generation = this.generation;
		const isCurrent = () => this.isCurrent(generation) && this.importRevision === revision;
		const roots = new Set([...this.discovered, ...this.open]);
		const targets = new Set<string>();
		let atCapacity = false;
		let pending = [...roots];
		for (let round = 0; round < MAX_IMPORT_ROUNDS && pending.length > 0; round += 1) {
			const next: string[] = [];
			for (const fromUri of pending) {
				for (const specifier of this.files.get(fromUri)?.imports ?? []) {
					for (const candidate of this.source.resolveImport(fromUri, specifier)) {
						if (
							roots.has(candidate) ||
							targets.has(candidate) ||
							!this.eligible(candidate)
						)
							continue;
						targets.add(candidate);
						if (!this.files.has(candidate)) {
							if (this.hasCapacity(candidate))
								await this.indexFile(candidate, isCurrent);
							else atCapacity = true;
						}
						if (!isCurrent()) return;
						if (this.files.has(candidate)) next.push(candidate);
					}
				}
			}
			pending = next;
		}
		if (!isCurrent()) return;
		let pruned = false;
		for (const uri of this.files.keys()) {
			if (roots.has(uri) || targets.has(uri)) continue;
			this.setFile(uri, undefined);
			pruned = true;
		}
		this.updateImportWatch(targets);
		if (pruned && atCapacity && recheckCapacity) await this.followImports(false);
	}

	private updateImportWatch(targets: ReadonlySet<string>): void {
		if (targets.size === this.imports.size && [...targets].every(uri => this.imports.has(uri)))
			return;
		this.unwatchImports?.();
		this.imports.clear();
		for (const uri of targets) this.imports.add(uri);
		this.unwatchImports =
			targets.size > 0
				? this.source.watchImports?.([...targets], event => {
						void this.applyEvent(event, false);
					})
				: undefined;
	}

	private buildSymbols(): VariableSymbols {
		if (this.files.size === 0) return emptySymbols(this.version);
		const definitions = new Map<string, VariableDefinition[]>();
		const colorProfileFallbacks = new Map<string, string>();
		const profilesByName = new Map<string, { uri: string; rawValue: string }[]>();
		for (const [uri, collected] of [...this.files].sort(([a], [b]) => a.localeCompare(b))) {
			for (const definition of collected.definitions) {
				const list = definitions.get(definition.name) ?? [];
				list.push(definition);
				definitions.set(definition.name, list);
			}
			for (const { name, rawValue } of collected.colorProfileFallbacks) {
				const sources = profilesByName.get(name) ?? [];
				sources.push({ uri, rawValue });
				profilesByName.set(name, sources);
				if (sources.length === 1) colorProfileFallbacks.set(name, rawValue);
				else colorProfileFallbacks.delete(name);
			}
		}
		return { definitions, colorProfileFallbacks, profilesByName, version: this.version };
	}
}
