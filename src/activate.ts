/**
 * 激活逻辑。由 `extension.ts` 调用, Node / Remote / Web 三种宿主共用。
 *
 * `StyleFileSource` 以注入方式传入而不是直接 import: 它是唯一与宿主能力相关的接缝
 * (glob 发现、读取、文件监听), 保留注入点让单元测试可以替换成内存实现。
 */
import * as vscode from "vscode";

import type { StyleFileSource } from "./adapters/types.js";
import {
	WorkspaceVariableIndex,
	type VariableIndexOptions,
} from "./adapters/workspace-variable-index.js";
import { registerCommands, syncHdrContextKey } from "./commands/register.js";
import { invalidPatterns } from "./configuration/disable-filter.js";
import { disableRulesOf, isDocumentHidden } from "./configuration/disable-gate.js";
import { loadConfiguration, type RuntimeConfiguration } from "./configuration/load.js";
import { CONFIG_SECTION } from "./configuration/schema.js";
import { maybeNotifyCoexistence } from "./features/coexistence/conflict-notice.js";
import { ConvertController } from "./features/convert/convert-controller.js";
import { HighlightController } from "./features/highlight/highlight-controller.js";
import { ColorHoverProvider } from "./features/info/hover-provider.js";
import { ColorSwatchProvider } from "./features/picker/color-provider.js";
import { isVariableLanguage } from "./core/scanner.js";
import { ChangeCoalescer } from "./index/change-coalescer.js";
import { DocumentIndexManager } from "./index/document-index-manager.js";
import { Logger } from "./logging/output-channel.js";

/** 合并索引通知后的装饰刷新。 */
const VARIABLE_CONTEXT_KEY = "variable-context";

export interface ActivateOptions {
	/** 基于 `workspace.fs` 与 `findFiles` 的实现由 `extension.ts` 注入; 测试可替换。 */
	readonly createStyleFileSource: () => StyleFileSource;
	readonly hostKind: "node" | "web";
}

export function activateShared(context: vscode.ExtensionContext, options: ActivateOptions): void {
	const logger = new Logger();
	context.subscriptions.push(logger);

	let cached: RuntimeConfiguration | undefined;
	let resourceConfigs = new WeakMap<vscode.TextDocument, RuntimeConfiguration>();
	const configFor = (document?: vscode.TextDocument): RuntimeConfiguration => {
		if (document) {
			let config = resourceConfigs.get(document);
			if (!config) {
				config = loadConfiguration(document);
				reportAdvancedIssues(config, logger);
				resourceConfigs.set(document, config);
			}
			return config;
		}
		if (!cached) cached = loadConfiguration();
		return cached;
	};

	const initial = configFor();
	logger.setLevel(initial.logLevel);
	logger.info(`activated on ${options.hostKind} extension host`);
	reportAdvancedIssues(initial, logger);

	// 样式文件来源以注入方式传入: 它是唯一与宿主能力相关的接缝 (glob 发现、读取、监听),
	// 保留注入点让单元测试可以替换成内存实现。
	const discoveryOptions = (): VariableIndexOptions => ({
		lookupGlobs: configFor().variablesLookupGlobs,
		maxIndexedFiles: configFor().maxIndexedFiles,
		folders: vscode.workspace.workspaceFolders?.map(folder => {
			const config = loadConfiguration(folder.uri);
			return {
				uri: folder.uri.toString(),
				lookupGlobs: config.variablesLookupGlobs,
				maxIndexedFiles: config.maxIndexedFiles,
			};
		}),
	});
	let discovery = discoveryOptions();
	const variableIndex = new WorkspaceVariableIndex(options.createStyleFileSource(), discovery);
	context.subscriptions.push({ dispose: () => variableIndex.dispose() });

	// 变量查表是同步的: 扫描期直接问符号表, 因此没有"先占位再异步补丁"的第二阶段。
	const manager = new DocumentIndexManager(
		document => configFor(document),
		logger,
		() => variableIndex.symbols()
	);
	context.subscriptions.push(manager);

	const variableContextCoalescer = new ChangeCoalescer();
	context.subscriptions.push(variableContextCoalescer);

	const highlight = new HighlightController(manager, document => configFor(document));
	context.subscriptions.push(highlight);

	const convert = new ConvertController(
		manager,
		document => configFor(document),
		logger,
		context.workspaceState
	);

	const hoverProvider = new ColorHoverProvider(manager, document => configFor(document));
	context.subscriptions.push(
		vscode.languages.registerHoverProvider({ scheme: "*", language: "*" }, hoverProvider)
	);

	// 行内色块与 Hover 取色器由 VS Code 渲染, 数据来自同一份索引。
	const swatchProvider = new ColorSwatchProvider(
		manager,
		document => configFor(document),
		logger
	);
	context.subscriptions.push(swatchProvider);

	const syncOpenDocument = (document: vscode.TextDocument): void => {
		const config = configFor(document);
		swatchProvider.syncDocument(document);
		if (!isVariableLanguage(document.languageId)) return;
		const uri = document.uri.toString();
		if (shouldTrack(document, config))
			variableIndex.upsert(uri, document.languageId, document.getText());
		else void variableIndex.refreshFromDisk(uri);
	};
	const refreshHdr = () =>
		syncHdrContextKey(configFor(vscode.window.activeTextEditor?.document).cssColorHdr);

	void refreshHdr();

	// 文档事件
	context.subscriptions.push(
		vscode.workspace.onDidChangeTextDocument(event => {
			if (event.contentChanges.length === 0) return;
			syncOpenDocument(event.document);
			if (!shouldTrack(event.document, configFor(event.document))) {
				// 文档可能是刚刚被编辑到超过大小阈值才转为隐身的; 直接 return 会把此前渲染的
				// 装饰留在屏幕上, 因为之后再没有任何事件会驱动这个文档重渲染。
				highlight.renderDocument(event.document);
				return;
			}
			manager.scheduleRefresh(event.document);
		}),
		vscode.workspace.onDidOpenTextDocument(document => {
			syncOpenDocument(document);
			if (!shouldTrack(document, configFor(document))) return;
			manager.scheduleRefresh(document);
		}),
		vscode.workspace.onDidCloseTextDocument(document => {
			swatchProvider.forget(document);
			manager.releaseDocument(document);
			highlight.forget(document);
			// 打开期间以编辑器内容参与变量表的文档, 关闭后恢复磁盘内容;
			// 磁盘上不存在 (untitled) 时移除其临时定义。
			if (isVariableLanguage(document.languageId)) {
				void variableIndex.refreshFromDisk(document.uri.toString());
			}
		}),
		vscode.workspace.onDidChangeWorkspaceFolders(() => {
			cached = undefined;
			resourceConfigs = new WeakMap();
			manager.invalidateAll();
			void rebuildVariableIndex();
			void refreshHdr();
		}),
		vscode.workspace.onDidGrantWorkspaceTrust(() => {
			void rebuildVariableIndex();
		}),
		vscode.window.onDidChangeActiveTextEditor(() => {
			void refreshHdr();
		}),
		// `contextualPreview: auto` 按当前主题选择 light-dark() 的分支, 因此换主题要重扫。
		vscode.window.onDidChangeActiveColorTheme(() => {
			cached = undefined;
			resourceConfigs = new WeakMap();
			manager.invalidateAll();
			highlight.clearAll();
			highlight.renderVisible();
		}),
		vscode.workspace.onDidChangeConfiguration(async event => {
			if (!event.affectsConfiguration(CONFIG_SECTION)) {
				if (
					event.affectsConfiguration("editor.defaultColorDecorators") ||
					event.affectsConfiguration("editor.colorDecoratorsLimit")
				)
					swatchProvider.invalidateProbes();
				return;
			}
			cached = undefined;
			resourceConfigs = new WeakMap();
			const config = configFor();
			logger.setLevel(config.logLevel);
			manager.invalidateAll();
			reportAdvancedIssues(config, logger);
			swatchProvider.invalidateProbes(true);
			const nextDiscovery = discoveryOptions();
			if (JSON.stringify(nextDiscovery) !== JSON.stringify(discovery)) {
				void rebuildVariableIndex(nextDiscovery);
			} else {
				for (const document of vscode.workspace.textDocuments) syncOpenDocument(document);
			}
			await refreshHdr();
			highlight.clearAll();
			highlight.renderVisible();
		})
	);

	variableIndex.onDidChange(change => {
		if (!manager.invalidateVariableContext(change.names, change.profiles)) return;
		variableContextCoalescer.schedule(VARIABLE_CONTEXT_KEY, () => {
			highlight.renderVisible();
		});
	});

	/**
	 * 全量重建变量索引并上报结果。
	 *
	 * 建索引不阻塞调用方: 就绪后由 onDidChange 通知触发一次重扫。初次激活与
	 * 发现参数 (lookupGlobs / maxIndexedFiles) 变化后的重建共用这一条路径。
	 */
	const rebuildVariableIndex = (next = discoveryOptions()): Promise<void> => {
		discovery = next;
		const rebuilding = variableIndex.reconfigure(next);
		for (const document of vscode.workspace.textDocuments) syncOpenDocument(document);
		return rebuilding
			.then(() => {
				const stats = variableIndex.stats;
				logger.info(
					`variable index ready: ${stats.files} files, ${stats.definitions} definitions`
				);
				if (stats.truncated) {
					logger.warnOnce(
						"variable-index-truncated",
						"variable index reached a folder or workspace file limit; " +
							"some definitions are not indexed (advanced.variables.maxIndexedFiles)"
					);
				}
				for (const uri of stats.failed) {
					logger.warnOnce(
						`variable-index-parse-failed:${uri}`,
						`stylesheet could not be parsed: ${uri}`
					);
				}
				for (const uri of stats.skipped) {
					logger.warnOnce(
						`variable-index-skipped:${uri}`,
						`stylesheet is too large to index: ${uri}`
					);
				}
			})
			.catch((error: unknown) => {
				logger.warnOnce(
					"variable-index-failed",
					`variable index build failed: ${String(error)}`
				);
			});
	};

	context.subscriptions.push(
		...registerCommands({
			manager,
			highlight,
			convert,
			logger,
			getConfig: configFor,
			refreshContext: async () => {
				await rebuildVariableIndex();
				swatchProvider.invalidateProbes(true);
			},
		})
	);

	void rebuildVariableIndex();
	highlight.renderVisible();

	void maybeNotifyCoexistence(context.workspaceState, initial.coexistenceNotify);
}

function shouldTrack(document: vscode.TextDocument, config: RuntimeConfiguration): boolean {
	return !isDocumentHidden(document, config);
}

function reportAdvancedIssues(config: RuntimeConfiguration, logger: Logger): void {
	for (const issue of config.advanced.issues) {
		const message = `advanced ${issue.kind}: ${issue.key} (${issue.scope})${issue.detail ? ` — ${issue.detail}` : ""}`;
		logger.warnOnce(`${issue.kind}:${issue.key}:${issue.scope}`, message);
	}

	// 无效的禁用模式是配置级问题, 与具体文档无关, 因此和上面的 advanced 告警同源上报:
	// 放在 `ensure()` 里会因隐身早退而漏报一部分情况。
	for (const pattern of invalidPatterns(disableRulesOf(config))) {
		logger.warnOnce(
			`invalid-pattern:${pattern}`,
			`invalid disable pattern skipped: ${pattern}`
		);
	}
}

export function deactivateShared(): void {
	// 资源全部通过 context.subscriptions 释放; 这里保留钩子以便将来扩展。
}
