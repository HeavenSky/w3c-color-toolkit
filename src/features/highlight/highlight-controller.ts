/**
 * 高亮控制器。
 *
 * 订阅索引更新, 只消费 `resolved` 或已显式采用预览假设的 match;
 * 装饰按 (预览色, 样式) 复用, 编辑器切换与文档关闭时释放。
 *
 * 装饰范围与 Hover 字段共用一份配置: `fields.enabled` / `fields.excluded`
 * 中被关掉的颜色语法不再高亮 (见 `features/fields/registry.ts`)。
 */
import * as vscode from "vscode";

import type { RuntimeConfiguration } from "../../configuration/load.js";
import type { DocumentIndexManager } from "../../index/document-index-manager.js";
import { isDocumentHidden } from "../../configuration/disable-gate.js";
import { black, white } from "../../core/contrast.js";
import { parseColorText } from "../../core/parser.js";
import { resolveHighlightSyntaxes } from "../fields/registry.js";

import { DecorationManager, type DecorationKey } from "./decoration-manager.js";
import { computePreviewColor, previewSource } from "./preview-color.js";

export class HighlightController implements vscode.Disposable {
	private readonly decorations = new DecorationManager();
	private readonly disposables: vscode.Disposable[] = [];

	constructor(
		private readonly manager: DocumentIndexManager,
		private readonly getConfig: (document: vscode.TextDocument) => RuntimeConfiguration
	) {
		this.disposables.push(
			manager.onDidUpdate(({ document }) => this.renderDocument(document)),
			vscode.window.onDidChangeVisibleTextEditors(() => this.renderVisible())
		);
	}

	/** 供测试与命令使用。 */
	get decorationTypeCount(): number {
		return this.decorations.typeCount;
	}

	renderVisible(): void {
		const editors = vscode.window.visibleTextEditors;
		for (const editor of editors) {
			void this.render(editor);
		}
		this.decorations.retainVisible(editors);
	}

	renderDocument(document: vscode.TextDocument): void {
		for (const editor of vscode.window.visibleTextEditors) {
			if (editor.document.uri.toString() !== document.uri.toString()) continue;
			void this.render(editor);
		}
	}

	private async render(editor: vscode.TextEditor): Promise<void> {
		const document = editor.document;
		const config = this.getConfig(document);

		if (isDocumentHidden(document, config) || !config.highlightEnabled) {
			this.decorations.clear(editor);
			return;
		}

		const snapshot = await this.manager.ensure(document);
		if (editor.document !== document || !vscode.window.visibleTextEditors.includes(editor))
			return;
		if (!snapshot) {
			return;
		}
		if (
			snapshot.documentVersion !== document.version ||
			this.manager.indexOf(document)?.current !== snapshot
		)
			return;

		const groups = new Map<string, { key: DecorationKey; ranges: vscode.Range[] }>();
		const backdrop =
			config.markerType === "background" ? editorBackdrop(document, config) : undefined;
		const seenRanges = new Set<string>();
		// 每次渲染构造一次: 字段表只有几十项, 比缓存失效逻辑更简单可靠。
		const syntaxes = resolveHighlightSyntaxes(
			config.fields,
			config.excludedFields,
			config.cssColorHdr
		);

		for (const match of snapshot.matches) {
			if (!syntaxes.allows(match.syntax)) continue;
			const resolved = previewSource(match);
			if (!resolved) continue;

			// 同一 range 不创建重复装饰。
			const rangeId = `${match.range.start}:${match.range.end}`;
			if (seenRanges.has(rangeId)) continue;
			seenRanges.add(rangeId);

			const preview = computePreviewColor(
				resolved,
				config.gamutMapping,
				config.hdrToneMapping,
				backdrop
			);
			const key: DecorationKey = {
				cssColor: preview.css,
				foreground: config.markerType === "background" ? preview.foregroundCss : undefined,
				markerType: config.markerType,
				markRuler: config.markRuler,
			};
			const id = `${key.markerType}|${key.cssColor}|${key.foreground ?? ""}|${key.markRuler}`;
			const group = groups.get(id) ?? { key, ranges: [] };
			group.ranges.push(
				new vscode.Range(
					document.positionAt(match.range.start),
					document.positionAt(match.range.end)
				)
			);
			groups.set(id, group);
		}

		this.decorations.apply(editor, groups);
	}

	clearAll(): void {
		for (const editor of vscode.window.visibleTextEditors) this.decorations.clear(editor);
	}

	forget(document: vscode.TextDocument): void {
		this.decorations.forget(document.uri.toString());
	}

	dispose(): void {
		for (const disposable of this.disposables) disposable.dispose();
		this.disposables.length = 0;
		this.decorations.dispose();
	}
}

function editorBackdrop(document: vscode.TextDocument, config: RuntimeConfiguration) {
	const workbench = vscode.workspace.getConfiguration("workbench", document);
	const colors = workbench.get<Record<string, unknown>>("colorCustomizations", {});
	const theme = workbench.get<string>("colorTheme");
	const themeColors = theme ? colors[`[${theme}]`] : undefined;
	const themed =
		themeColors && typeof themeColors === "object"
			? (themeColors as Record<string, unknown>)["editor.background"]
			: undefined;
	const raw = themed ?? colors["editor.background"];
	const custom = typeof raw === "string" ? parseColorText(raw, config)?.resolved : undefined;
	if (custom?.alpha === 1) return custom;
	const kind = vscode.window.activeColorTheme.kind;
	return kind === vscode.ColorThemeKind.Dark || kind === vscode.ColorThemeKind.HighContrast
		? black()
		: white();
}
