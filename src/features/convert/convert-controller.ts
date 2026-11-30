/**
 * 转换控制器。
 *
 * 关键行为:
 * - 支持多选区; 空选区时使用光标所在的索引 match;
 * - 非空选区必须完整构成单个颜色表达式;
 * - 先解析全部选区, 全部成功后执行一次 `TextEditor.edit()`;
 *   任一失败则不写入任何内容并列出失败选区;
 * - contextual 只有在用户显式配置预览上下文并确认后才能转换。
 */
import * as vscode from "vscode";

import { isDocumentHidden } from "../../configuration/disable-gate.js";
import type { RuntimeConfiguration } from "../../configuration/load.js";
import type { TargetFormat } from "../../core/serializer.js";
import type { ColorMatch, SerializerOptions } from "../../core/types.js";
import type { DocumentIndexManager } from "../../index/document-index-manager.js";
import { t } from "../../l10n/strings.js";
import type { Logger } from "../../logging/output-channel.js";

import { createRecentStore, pickTargetFormat, type RecentStore } from "./format-picker.js";
import {
	convertSource,
	isRejection,
	previewConversion,
	type ConvertPolicy,
	type ConvertRejection,
} from "./presentations.js";
import { writableMatchCheck } from "./writable-match.js";

interface PlannedEdit {
	readonly range: vscode.Range;
	readonly start: number;
	readonly end: number;
	readonly raw: string;
	readonly text: string;
}

interface FailedSelection {
	readonly line: number;
	readonly rejection: ConvertRejection;
}

export class ConvertController {
	private readonly recent: RecentStore;

	constructor(
		private readonly manager: DocumentIndexManager,
		private readonly getConfig: (document: vscode.TextDocument) => RuntimeConfiguration,
		private readonly logger: Logger,
		memento: vscode.Memento
	) {
		this.recent = createRecentStore(memento);
	}

	private serializerOptions(config: RuntimeConfiguration): SerializerOptions {
		return {
			precision: config.precision,
			hexCase: config.hexCase,
			hexAlphaOrder: config.hexAlphaOrder,
			syntax: config.convertSyntax,
			gamutMapping: config.gamutMapping,
			computeMissingComponents: config.missingComponentLoss === "compute",
		};
	}

	private policy(config: RuntimeConfiguration, allowAssumedContextual: boolean): ConvertPolicy {
		return {
			alphaLoss: config.alphaLoss,
			missingComponentLoss: config.missingComponentLoss,
			namedColorFallback: config.namedColorFallback,
			allowAssumedContextual,
		};
	}

	/** 收集当前编辑器需要处理的 match; 未命中颜色的空选区记入 `missedLines`。 */
	private async collectMatches(
		editor: vscode.TextEditor,
		selections: readonly vscode.Selection[]
	): Promise<{
		readonly matches: readonly { match: ColorMatch; range: vscode.Range }[];
		readonly missedLines: readonly number[];
	}> {
		const document = editor.document;
		const snapshot = await this.manager.ensure(document);
		const index = this.manager.indexOf(document);
		if (
			!snapshot ||
			snapshot !== index?.current ||
			snapshot.documentVersion !== document.version
		)
			return { matches: [], missedLines: [] };
		const out: { match: ColorMatch; range: vscode.Range }[] = [];
		const missedLines: number[] = [];

		for (const selection of selections) {
			if (selection.isEmpty) {
				const match = index?.findAtOffset(document.offsetAt(selection.active));
				if (match) {
					out.push({
						match,
						range: new vscode.Range(
							document.positionAt(match.range.start),
							document.positionAt(match.range.end)
						),
					});
					continue;
				}
				// 未命中颜色的空选区按失败记录: 转换是全有或全无, 不能静默丢弃,
				// 否则一个光标在颜色上、另一个在普通文本上时仍会改写。
				missedLines.push(selection.active.line);
				continue;
			}

			const start = document.offsetAt(selection.start);
			const end = document.offsetAt(selection.end);
			const inside = index?.findInRange(start, end) ?? [];
			// 非空选区必须完整构成单个颜色表达式。
			const exact = inside.find(
				match => match.range.start === start && match.range.end === end
			);
			if (exact) {
				out.push({ match: exact, range: new vscode.Range(selection.start, selection.end) });
			} else {
				out.push({
					match: {
						raw: document.getText(selection),
						range: { start, end },
						syntax: "selection",
						specLevel: "color-4",
						experimental: false,
						resolution: "invalid",
						diagnostics: [],
					},
					range: new vscode.Range(selection.start, selection.end),
				});
			}
		}
		return { matches: out, missedLines };
	}

	/** Quick Pick 入口。 */
	async convertWithPicker(editor: vscode.TextEditor, copyOnly = false): Promise<void> {
		const document = editor.document;
		const version = document.version;
		const selections = editor.selections;
		const config = this.getConfig(document);
		// 隐身文档上静默无操作: 闸门必须在任何 showInformationMessage 之前, 否则会弹出
		// "光标处没有颜色", 而隐身的语义是这个扩展在这里根本不存在。
		if (isDocumentHidden(editor.document, config)) return;
		if (!config.convertEnabled) return;

		const { matches } = await this.collectMatches(editor, selections);
		if (editor.document !== document || document.version !== version) return;
		if (matches.length === 0) {
			void vscode.window.showInformationMessage(t("ui.noColorAtCursor"));
			return;
		}

		const first = matches[0];
		const source = writableMatchCheck(document.getText(), document.languageId)(first.match)
			? convertSource(first.match, this.policy(config, false))
			: { rejection: { kind: "invalid" } as const };
		if ("rejection" in source) {
			this.reportRejections([{ line: first.range.start.line, rejection: source.rejection }]);
			return;
		}

		const target = await pickTargetFormat({
			titleKey: copyOnly ? "quickPick.copyTitle" : "quickPick.convertTitle",
			resolved: source.resolved,
			serializerOptions: this.serializerOptions(config),
			policy: this.policy(config, false),
			config,
			recent: this.recent,
			currentText: first.match.raw,
		});
		if (!target) return;

		await this.recent.push(target);
		if (editor.document !== document || document.version !== version) {
			void vscode.window.showWarningMessage(t("convert.documentChanged"));
			return;
		}
		await this.execute(editor, target, copyOnly, selections);
	}

	/** 直达命令入口。 */
	async convertTo(editor: vscode.TextEditor, target: TargetFormat): Promise<void> {
		await this.execute(editor, target, false);
	}

	/** 复制到剪贴板, 不修改文档。 */
	async copy(editor: vscode.TextEditor, target: TargetFormat): Promise<void> {
		await this.execute(editor, target, true);
	}

	private async execute(
		editor: vscode.TextEditor,
		target: TargetFormat,
		copyOnly: boolean,
		selections: readonly vscode.Selection[] = editor.selections
	): Promise<void> {
		const document = editor.document;
		const version = document.version;
		const config = this.getConfig(document);
		if (isDocumentHidden(document, config) || !config.convertEnabled) return;

		const { matches, missedLines } = await this.collectMatches(editor, selections);
		if (editor.document !== document || document.version !== version) {
			void vscode.window.showWarningMessage(t("convert.documentChanged"));
			return;
		}
		if (matches.length === 0) {
			void vscode.window.showInformationMessage(t("ui.noColorAtCursor"));
			return;
		}

		const options = this.serializerOptions(config);
		const edits: PlannedEdit[] = [];
		const policy = this.policy(config, false);
		const isWritable = writableMatchCheck(document.getText(), document.languageId);
		// 未命中颜色的空选区按失败处理, 与其他拒绝一起阻断整次写入。
		const failures: FailedSelection[] = missedLines.map(line => ({
			line,
			rejection: { kind: "invalid" as const },
		}));
		const confirmations = new Set<"alpha-loss" | "missing-component-loss">();

		for (const entry of matches) {
			const source =
				entry.match.resolution !== "invalid" && isWritable(entry.match)
					? convertSource(entry.match, policy)
					: { rejection: { kind: "invalid" } as const };
			if ("rejection" in source) {
				failures.push({ line: entry.range.start.line, rejection: source.rejection });
				continue;
			}
			const preview = previewConversion(source.resolved, target, options, policy);
			if (isRejection(preview)) {
				failures.push({ line: entry.range.start.line, rejection: preview.rejection });
				continue;
			}
			for (const item of preview.needsConfirmation) confirmations.add(item);
			edits.push({
				...entry.match.range,
				range: entry.range,
				raw: entry.match.raw,
				text: preview.serialized.text,
			});
		}

		// 任一失败时不执行部分写入。
		if (failures.length > 0) {
			this.reportRejections(failures);
			return;
		}

		const distinct = [
			...new Map(edits.map(edit => [`${edit.start}:${edit.end}`, edit])).values(),
		];
		const ordered = [...distinct].sort((a, b) => a.start - b.start);
		if (
			!copyOnly &&
			ordered.some((edit, index) => index > 0 && edit.start < ordered[index - 1].end)
		) {
			void vscode.window.showWarningMessage(t("convert.overlappingSelections"));
			return;
		}

		if (confirmations.size > 0 && !(await this.confirm(confirmations))) return;
		const currentText = document.getText();
		if (
			editor.document !== document ||
			document.version !== version ||
			distinct.some(edit => currentText.slice(edit.start, edit.end) !== edit.raw)
		) {
			void vscode.window.showWarningMessage(t("convert.documentChanged"));
			return;
		}
		if (copyOnly) {
			const texts = distinct.map(edit => edit.text);
			await vscode.env.clipboard.writeText(texts.join("\n"));
			void vscode.window.showInformationMessage(t("ui.copied", texts.join(", ")));
			return;
		}
		try {
			const applied = await editor.edit(builder => {
				for (const edit of distinct) builder.replace(edit.range, edit.text);
			});
			if (applied) return;
		} catch {
			// 编辑操作被宿主拒绝时, 与返回 false 使用同一条提示。
		}
		void vscode.window.showWarningMessage(t("convert.editFailed"));
	}

	private async confirm(
		items: ReadonlySet<"alpha-loss" | "missing-component-loss">
	): Promise<boolean> {
		const messages: string[] = [];
		if (items.has("alpha-loss")) messages.push(t("convert.confirmAlphaLoss"));
		if (items.has("missing-component-loss"))
			messages.push(t("convert.confirmMissingComponents"));
		const answer = await vscode.window.showWarningMessage(
			messages.join(" "),
			{ modal: true },
			t("convert.yes")
		);
		return answer === t("convert.yes");
	}

	private reportRejections(failures: readonly FailedSelection[]): void {
		const details = failures.map(failure => {
			const line = failure.line + 1;
			switch (failure.rejection.kind) {
				case "contextual":
					return `${line}: ${t("convert.rejectedContextual", failure.rejection.detail)}`;
				case "alpha-loss":
					return `${line}: ${t("convert.rejectedAlphaLoss", failure.rejection.target)}`;
				case "named-color-no-exact-match":
					return `${line}: ${t("convert.rejectedNamedColor")}`;
				default:
					return `${line}: ${t("convert.rejectedInvalid")}`;
			}
		});
		this.logger.report("convert", details);
		void vscode.window.showWarningMessage(t("convert.failedSelections", details.join("; ")));
	}
}
