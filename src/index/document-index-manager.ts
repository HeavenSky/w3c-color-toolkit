/**
 * 每个文档唯一索引实例的管理者。
 *
 * - key 为 `document.uri.toString()`;
 * - 非可见文档最多缓存 20 个, 使用 LRU 释放;
 * - 文档关闭、配置失效与 dispose 时释放索引、监听器和装饰。
 */
import * as vscode from "vscode";

import { indentedSassCommentRanges } from "../adapters/indented-sass.js";
import { lookupVariable, toVariableValue } from "../adapters/variable-resolver.js";
import type { VariableSymbols } from "../adapters/types.js";
import {
	isVariableLanguage,
	isCssLikeLanguage,
	scanTextWork,
	supportsLineComments,
	type ScanOptions,
} from "../core/scanner.js";
import { parseColorText } from "../core/parser.js";
import type { ResolvedColor, ResolveVariable } from "../core/types.js";
import { hiddenReason } from "../configuration/disable-gate.js";
import type { RuntimeConfiguration } from "../configuration/load.js";
import { configurationDigest } from "../configuration/load.js";
import type { Logger } from "../logging/output-channel.js";

import { ChangeCoalescer } from "./change-coalescer.js";
import {
	DocumentColorIndex,
	type IndexKeyParts,
	type IndexSnapshot,
} from "./document-color-index.js";

export const MAX_CACHED_HIDDEN_DOCUMENTS = 20;

export interface IndexUpdate {
	readonly document: vscode.TextDocument;
	readonly snapshot: IndexSnapshot;
}

export interface VariableAccess {
	/** 变量取值回调; 缺省表示该文档不解析变量。 */
	readonly resolveVariable?: ResolveVariable;
	/** `@color-profile` 名称 → fallback 颜色。 */
	readonly colorProfileFallbacks?: ReadonlyMap<string, ResolvedColor>;
	readonly resolveColorProfile?: (name: string) => ResolvedColor | undefined;
}

export function scanOptionsFor(
	config: RuntimeConfiguration,
	languageId: string,
	variables: VariableAccess = {}
): ScanOptions {
	return {
		cssColor6: config.cssColor6,
		cssColorHdr: config.cssColorHdr,
		contextualPreview: config.contextualPreview,
		hdrAssumedHeadroom: config.hdrAssumedHeadroom,
		hexAlphaOrder: config.hexAlphaOrder,
		// `@color-profile` 的 fallback 由变量索引顺带产出, 接上即可让自定义色彩空间可预览。
		colorProfileFallbacks: variables.colorProfileFallbacks,
		resolveColorProfile: variables.resolveColorProfile,
		matchWords: config.matchWords,
		cssLikeLanguage: isCssLikeLanguage(languageId),
		scanComments: config.scanComments,
		scanStrings: config.scanStrings,
		lineComments: supportsLineComments(languageId),
		maxMatches: config.maxMatchesPerDocument,
		variableSyntax:
			config.variablesResolve && isVariableLanguage(languageId, config.variablesLanguageIds),
		resolveVariable: config.variablesResolve ? variables.resolveVariable : undefined,
		maxResolveDepth: config.maxResolveDepth,
	};
}

export class DocumentIndexManager implements vscode.Disposable {
	private readonly indexes = new Map<string, DocumentColorIndex>();
	/** LRU: 最近使用的 key 排在末尾。 */
	private readonly usage: string[] = [];
	private readonly coalescer = new ChangeCoalescer();
	private readonly emitter = new vscode.EventEmitter<IndexUpdate>();
	private readonly dependencies = new Map<
		string,
		{ names: ReadonlySet<string>; profiles: boolean }
	>();
	private readonly pending = new Map<
		string,
		{
			document: vscode.TextDocument;
			version: number;
			digest: string;
			result: Promise<IndexSnapshot | undefined>;
		}
	>();
	private profileCache = new WeakMap<
		vscode.TextDocument,
		{ version: number; digest: string; map: Map<string, ResolvedColor | undefined> }
	>();

	readonly onDidUpdate = this.emitter.event;

	/**
	 * `getSymbols` 返回工作区变量符号表; 查询是同步的, 因此扫描一次即得最终结果。
	 * 索引尚未就绪时返回空表即可。
	 */
	constructor(
		private readonly getConfig: (document: vscode.TextDocument) => RuntimeConfiguration,
		private readonly logger: Logger,
		private readonly getSymbols: () => VariableSymbols
	) {}

	invalidateVariableContext(names: ReadonlySet<string>, profiles: boolean): boolean {
		let affected = this.pending.size > 0;
		this.pending.clear();
		for (const [key, dependencies] of this.dependencies) {
			if (
				!(profiles && dependencies.profiles) &&
				![...names].some(name => dependencies.names.has(name))
			)
				continue;
			this.indexes.get(key)?.invalidate();
			affected = true;
		}
		return affected;
	}

	private touch(key: string): void {
		const existing = this.usage.indexOf(key);
		if (existing >= 0) this.usage.splice(existing, 1);
		this.usage.push(key);
		this.evictIfNeeded();
	}

	private visibleKeys(): Set<string> {
		const keys = new Set<string>();
		for (const editor of vscode.window.visibleTextEditors) {
			keys.add(editor.document.uri.toString());
		}
		return keys;
	}

	private evictIfNeeded(): void {
		const visible = this.visibleKeys();
		const hidden = this.usage.filter(key => !visible.has(key));
		while (hidden.length > MAX_CACHED_HIDDEN_DOCUMENTS) {
			const key = hidden.shift();
			if (!key) break;
			this.release(key);
		}
	}

	private indexFor(document: vscode.TextDocument): DocumentColorIndex {
		const key = document.uri.toString();
		let index = this.indexes.get(key);
		if (!index) {
			index = new DocumentColorIndex();
			this.indexes.set(key, index);
		}
		this.touch(key);
		return index;
	}

	/** 获取最新索引; 分批扫描期间允许处理其他编辑器事件。 */
	async ensure(document: vscode.TextDocument): Promise<IndexSnapshot | undefined> {
		if (document.isClosed) return undefined;
		const config = this.getConfig(document);

		const hidden = hiddenReason(document, config);
		if (hidden) {
			const key = document.uri.toString();
			if (hidden !== "disabled" && hidden !== "output-scheme") {
				this.logger.warnOnce(
					`hidden:${hidden}:${key}`,
					`document is hidden (${hidden}): ${key}`
				);
			}
			// 丢掉索引实例: 留着只会是一份没人该读的旧快照。
			this.release(key);
			return undefined;
		}

		const key = document.uri.toString();
		const index = this.indexFor(document);
		const version = document.version;
		const digest = configurationDigest(config);
		const parts: IndexKeyParts = {
			documentVersion: version,
			configDigest: digest,
			variableContextVersion: 0,
		};
		if (index.isFresh(parts)) return index.current;
		const existing = this.pending.get(key);
		if (
			existing?.document === document &&
			existing.version === version &&
			existing.digest === digest
		)
			return existing.result;
		const symbols = this.getSymbols();

		const valid = () =>
			this.pending.get(key) === request &&
			this.indexes.get(key) === index &&
			document.version === version &&
			!document.isClosed;
		const result = Promise.resolve()
			.then(async () => {
				if (!valid()) return undefined;
				const names = new Set<string>();
				let profiles = false;
				const options = scanOptionsFor(config, document.languageId, {
					resolveVariable: (name, atOffset) => {
						names.add(name);
						return toVariableValue(
							lookupVariable(name, { fromUri: key, atOffset }, symbols)
						);
					},
					resolveColorProfile: name => {
						profiles = true;
						return this.colorProfileFallback(document, symbols, config, digest, name);
					},
				});
				const text = document.getText();
				const work = scanTextWork(
					text,
					document.languageId === "sass"
						? { ...options, commentRanges: indentedSassCommentRanges(text) }
						: options
				);
				let deadline = performance.now() + SCAN_SLICE_MS;
				for (;;) {
					const step = work.next();
					if (step.done) {
						const snapshot = { ...parts, ...step.value };
						index.accept(snapshot);
						this.dependencies.set(key, { names, profiles });
						if (snapshot.truncated) {
							this.logger.warnOnce(
								`truncated:${key}`,
								`document scan reached its limit (${config.maxMatchesPerDocument} colors): ${key}`
							);
						}
						return snapshot;
					}
					if (performance.now() < deadline) continue;
					await new Promise<void>(resolve => setTimeout(resolve, 0));
					if (!valid()) return undefined;
					deadline = performance.now() + SCAN_SLICE_MS;
				}
			})
			.finally(() => {
				if (this.pending.get(key) === request) this.pending.delete(key);
			});
		const request = { document, version, digest, result };
		this.pending.set(key, request);
		return result;
	}

	/** `@color-profile` 的 fallback 文本解析成颜色; 按符号表版本缓存, 避免每次扫描重复解析。 */
	private colorProfileFallback(
		document: vscode.TextDocument,
		symbols: VariableSymbols,
		config: RuntimeConfiguration,
		digest: string,
		name: string
	): ResolvedColor | undefined {
		const cached = this.profileCache.get(document);
		const map =
			cached?.version === symbols.version && cached.digest === digest
				? cached.map
				: new Map<string, ResolvedColor | undefined>();
		if (map.has(name)) return map.get(name);

		let rawValue = symbols.colorProfileFallbacks.get(name);
		const candidates = symbols.profilesByName?.get(name);
		if (candidates) {
			const folder = vscode.workspace.getWorkspaceFolder(document.uri)?.uri.toString();
			const uri = document.uri.toString();
			const own = candidates.filter(candidate => candidate.uri === uri);
			const eligible =
				own.length > 0
					? own
					: candidates.filter(
							candidate =>
								folder !== undefined &&
								folder ===
									vscode.workspace
										.getWorkspaceFolder(vscode.Uri.parse(candidate.uri))
										?.uri.toString()
						);
			rawValue = eligible.length === 1 ? eligible[0].rawValue : undefined;
		}
		const resolved =
			rawValue === undefined
				? undefined
				: parseColorText(rawValue, scanOptionsFor(config, document.languageId))?.resolved;
		map.set(name, resolved);
		this.profileCache.set(document, { version: symbols.version, digest, map });
		return resolved;
	}

	/** 合并窗口内的重复变更后刷新, 并广播更新。 */
	scheduleRefresh(document: vscode.TextDocument): void {
		const key = document.uri.toString();
		this.coalescer.schedule(key, async () => {
			// 文档可能在窗口内被关闭。
			if (document.isClosed) {
				this.release(key);
				return;
			}
			const snapshot = await this.ensure(document);
			if (snapshot) this.emitter.fire({ document, snapshot });
		});
	}

	/** 立即刷新, 跳过合并窗口。 */
	async refreshNow(document: vscode.TextDocument): Promise<IndexSnapshot | undefined> {
		this.coalescer.cancel(document.uri.toString());
		const snapshot = await this.ensure(document);
		if (snapshot) this.emitter.fire({ document, snapshot });
		return snapshot;
	}

	indexOf(document: vscode.TextDocument): DocumentColorIndex | undefined {
		return this.indexes.get(document.uri.toString());
	}

	/** 丢弃某个文档的索引。 */
	release(key: string): void {
		this.coalescer.cancel(key);
		this.indexes.delete(key);
		this.pending.delete(key);
		this.dependencies.delete(key);
		const index = this.usage.indexOf(key);
		if (index >= 0) this.usage.splice(index, 1);
	}

	releaseDocument(document: vscode.TextDocument): void {
		this.release(document.uri.toString());
	}

	/** 配置变化: 全部索引失效, 但保留实例以复用。 */
	invalidateAll(): void {
		this.pending.clear();
		this.profileCache = new WeakMap();
		for (const index of this.indexes.values()) index.invalidate();
		this.logger.resetOnce();
	}

	clear(): void {
		for (const key of this.indexes.keys()) this.release(key);
	}

	get size(): number {
		return this.indexes.size;
	}

	dispose(): void {
		this.clear();
		this.coalescer.dispose();
		this.emitter.dispose();
	}
}

const SCAN_SLICE_MS = 12;
