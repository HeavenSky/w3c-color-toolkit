/**
 * 命令注册。
 *
 * 5 个可见命令 + 30 个隐藏命令 (24 个 `convertTo.*` 与 6 个 `manage` 条目)。
 * 隐藏只作用于命令面板, 用户仍可在 Keyboard Shortcuts 中绑定。
 * 本期不声明任何默认快捷键。
 */
import * as vscode from "vscode";

import { isDocumentHidden } from "../configuration/disable-gate.js";
import type { RuntimeConfiguration } from "../configuration/load.js";
import {
	isFunctionNode,
	isSimpleBlockNode,
	nodeSourceIndices,
	parseComponentValues,
	type ComponentValue,
} from "../core/csstools-bridge.js";
import { parseColorText } from "../core/parser.js";
import { formatByCommandSuffix } from "../features/convert/format-catalog.js";
import type { ConvertController } from "../features/convert/convert-controller.js";
import type { HighlightController } from "../features/highlight/highlight-controller.js";
import type { DocumentIndexManager } from "../index/document-index-manager.js";
import { t } from "../l10n/strings.js";
import type { Logger } from "../logging/output-channel.js";

import { CONVERT_COMMANDS, COMMAND_PREFIX, HDR_CONTEXT_KEY } from "./ids.js";
import {
	effectiveConfigurationLines,
	runConfigureColorFields,
	runManage,
	runToggleFeatures,
} from "./quick-pick.js";
import { renderSupportMatrix } from "./support-matrix.js";

export interface CommandDependencies {
	readonly manager: DocumentIndexManager;
	readonly highlight: HighlightController;
	readonly convert: ConvertController;
	readonly logger: Logger;
	readonly getConfig: (document?: vscode.TextDocument) => RuntimeConfiguration;
	readonly refreshContext: () => Promise<void>;
}

function activeEditor(): vscode.TextEditor | undefined {
	const editor = vscode.window.activeTextEditor;
	if (!editor) {
		void vscode.window.showInformationMessage(t("ui.noEditor"));
		return undefined;
	}
	return editor;
}

export function registerCommands(deps: CommandDependencies): vscode.Disposable[] {
	const { manager, highlight, convert, logger, getConfig, refreshContext } = deps;
	const disposables: vscode.Disposable[] = [];
	const register = (id: string, handler: (...args: unknown[]) => unknown): void => {
		disposables.push(vscode.commands.registerCommand(id, handler));
	};

	// ── 可见命令 (5) ────────────────────────────────────────────────
	register(`${COMMAND_PREFIX}.convert`, async () => {
		const editor = activeEditor();
		if (editor) await convert.convertWithPicker(editor, false);
	});

	register(`${COMMAND_PREFIX}.copyColorAs`, async () => {
		const editor = activeEditor();
		if (editor) await convert.convertWithPicker(editor, true);
	});

	register(`${COMMAND_PREFIX}.toggleFeatures`, async () => {
		await runToggleFeatures(getConfig());
	});

	register(`${COMMAND_PREFIX}.configureColorFields`, async () => {
		await runConfigureColorFields(getConfig());
	});

	register(`${COMMAND_PREFIX}.manage`, async () => {
		await runManage();
	});

	// ── 隐藏的 24 个直达转换命令 ──────────────────────────────────
	for (const command of CONVERT_COMMANDS) {
		const suffix = command.id.slice(`${COMMAND_PREFIX}.convertTo.`.length);
		const entry = formatByCommandSuffix(suffix);
		if (!entry) continue;
		register(command.id, async () => {
			const editor = activeEditor();
			if (!editor) return;
			const config = getConfig(editor.document);
			if (isDocumentHidden(editor.document, config)) return;
			if (entry.experimental && !config.cssColorHdr) {
				logger.warnOnce(
					`hdr-disabled:${command.id}`,
					`${command.id} requires the cssColorHdr experimental switch`
				);
				void vscode.window.showInformationMessage(
					t("diagnostic.experimentalDisabledHdr", entry.label)
				);
				return;
			}
			await convert.convertTo(editor, entry.target);
		});
	}

	// ── 隐藏的 6 个 manage 动作 ────────────────────────────────────
	register(`${COMMAND_PREFIX}.showEffectiveConfiguration`, () => {
		logger.report(
			"effective configuration",
			effectiveConfigurationLines(getConfig(vscode.window.activeTextEditor?.document))
		);
		logger.show();
	});

	register(`${COMMAND_PREFIX}.showSupportMatrix`, async () => {
		const config = getConfig();
		const document = await vscode.workspace.openTextDocument({
			language: "markdown",
			content: renderSupportMatrix(config),
		});
		await vscode.window.showTextDocument(document, { preview: true });
	});

	register(`${COMMAND_PREFIX}.rescanDocument`, async () => {
		const editor = activeEditor();
		if (!editor) return;
		const document = editor.document;
		await refreshContext();
		if (document.isClosed) return;
		manager.releaseDocument(document);
		await manager.refreshNow(document);
		highlight.renderDocument(document);
	});

	register(`${COMMAND_PREFIX}.clearIndexCache`, async () => {
		await refreshContext();
		manager.clear();
		highlight.clearAll();
		highlight.renderVisible();
	});

	register(`${COMMAND_PREFIX}.showOutputChannel`, () => {
		logger.show();
	});

	register(`${COMMAND_PREFIX}.reportUnsupportedSyntax`, async () => {
		const editor = activeEditor();
		if (!editor) return;
		const document = editor.document;
		// 隐身文档上静默无操作, 与转换命令一致; 原因已由 ensure() 记进 Output Channel。
		const config = getConfig(document);
		if (isDocumentHidden(document, config)) return;
		const version = document.version;
		await manager.ensure(document);
		if (document.version !== version || document.isClosed) return;
		const index = manager.indexOf(document);
		const offset = document.offsetAt(editor.selection.active);
		const indexed = index?.findAtOffset(offset);
		const raw = editor.selection.isEmpty
			? (indexed?.raw ?? expressionAtCursor(document, editor.selection.active))
			: document.getText(editor.selection);
		const match =
			indexed?.raw === raw ? indexed : raw ? parseColorText(raw, config) : undefined;
		if (!raw) {
			void vscode.window.showInformationMessage(t("ui.noColorAtCursor"));
			return;
		}
		logger.report("unsupported syntax", [
			`raw: ${raw}`,
			`syntax: ${match?.syntax ?? "unknown"}`,
			`specLevel: ${match?.specLevel ?? "none"}`,
			`resolution: ${match?.resolution ?? "invalid"}`,
			...(match?.diagnostics ?? []).map(
				diagnostic => `diagnostic: ${diagnostic.code} ${diagnostic.messageKey}`
			),
		]);
		logger.show();
	});

	return disposables;
}

function expressionAtCursor(
	document: vscode.TextDocument,
	position: vscode.Position
): string | undefined {
	const text = document.lineAt(position.line).text;
	const find = (nodes: readonly ComponentValue[]): string | undefined => {
		for (const node of nodes) {
			if (!isFunctionNode(node) && !isSimpleBlockNode(node)) continue;
			const indices = nodeSourceIndices(node);
			if (!indices || position.character < indices[0] || position.character > indices[1])
				continue;
			const inner = find(node.value);
			if (inner) return inner;
			if (isFunctionNode(node)) return text.slice(indices[0], indices[1] + 1);
		}
		return undefined;
	};
	return find(parseComponentValues(text));
}

/** 维护实验命令使用的 context key。 */
export async function syncHdrContextKey(enabled: boolean): Promise<void> {
	await vscode.commands.executeCommand("setContext", HDR_CONTEXT_KEY, enabled);
}
