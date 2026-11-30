/**
 * 装饰类型的复用与释放。
 *
 * key 为"最终预览色 + marker 样式", 因此同色同样式只创建一个 decoration type
 * (旧 Color Highlight 每个颜色都新建一个, 会随文件增大持续增长内存)。
 */
import * as vscode from "vscode";

import type { MarkerType } from "../../configuration/load.js";

export interface DecorationKey {
	readonly cssColor: string;
	readonly foreground?: string;
	readonly markerType: MarkerType;
	readonly markRuler: boolean;
}

function keyOf(key: DecorationKey): string {
	return `${key.markerType}|${key.cssColor}|${key.foreground ?? ""}|${key.markRuler ? "r" : ""}`;
}

function optionsFor(key: DecorationKey): vscode.DecorationRenderOptions {
	const base: vscode.DecorationRenderOptions = {
		rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
	};
	if (key.markRuler) {
		base.overviewRulerColor = key.cssColor;
		base.overviewRulerLane = vscode.OverviewRulerLane.Right;
	}

	switch (key.markerType) {
		case "background":
			return { ...base, backgroundColor: key.cssColor, color: key.foreground };
		case "foreground":
			return { ...base, color: key.cssColor };
		case "outline":
			return { ...base, outline: `2px solid ${key.cssColor}` };
		case "underline":
			return { ...base, textDecoration: `none; border-bottom: 2px solid ${key.cssColor}` };
		case "dot-before":
			return {
				...base,
				before: {
					contentText: "•",
					color: key.cssColor,
					margin: "0 0.2em 0 0",
					fontWeight: "bold",
				},
			};
		case "dot-after":
			return {
				...base,
				after: {
					contentText: "•",
					color: key.cssColor,
					margin: "0 0 0 0.2em",
					fontWeight: "bold",
				},
			};
		// 实心色块: 用不可断行空格加背景色画出, 边框保证纯白/纯黑在同色背景上仍可见。
		case "square-before":
			return {
				...base,
				before: {
					contentText: "\u00a0",
					backgroundColor: key.cssColor,
					border: "1px solid #80808080",
					width: "0.8em",
					height: "0.8em",
					margin: "0 0.25em 0 0",
				},
			};
		case "square-after":
			return {
				...base,
				after: {
					contentText: "\u00a0",
					backgroundColor: key.cssColor,
					border: "1px solid #80808080",
					width: "0.8em",
					height: "0.8em",
					margin: "0 0 0 0.25em",
				},
			};
		default:
			return base;
	}
}

export class DecorationManager implements vscode.Disposable {
	private readonly types = new Map<
		string,
		{ readonly type: vscode.TextEditorDecorationType; references: number }
	>();
	/** 每个编辑器当前使用过的 key, 用于清空不再使用的装饰。 */
	private readonly appliedByEditor = new Map<vscode.TextEditor, Set<string>>();

	get typeCount(): number {
		return this.types.size;
	}

	private typeFor(key: DecorationKey, addReference: boolean): vscode.TextEditorDecorationType {
		const id = keyOf(key);
		let entry = this.types.get(id);
		if (!entry) {
			entry = {
				type: vscode.window.createTextEditorDecorationType(optionsFor(key)),
				references: 0,
			};
			this.types.set(id, entry);
		}
		if (addReference) entry.references += 1;
		return entry.type;
	}

	private release(editor: vscode.TextEditor, id: string): void {
		const entry = this.types.get(id);
		if (!entry) return;
		editor.setDecorations(entry.type, []);
		entry.references -= 1;
		if (entry.references === 0) {
			entry.type.dispose();
			this.types.delete(id);
		}
	}

	/** 一次性把某个编辑器的全部装饰应用完成。 */
	apply(
		editor: vscode.TextEditor,
		groups: ReadonlyMap<string, { key: DecorationKey; ranges: vscode.Range[] }>
	): void {
		const previous = this.appliedByEditor.get(editor);
		const current = new Set<string>();

		for (const [, group] of groups) {
			const id = keyOf(group.key);
			const addReference = !previous?.has(id) && !current.has(id);
			current.add(id);
			editor.setDecorations(this.typeFor(group.key, addReference), group.ranges);
		}

		// 上一轮用过但这一轮没有的 key 需要显式清空, 否则残留装饰。
		for (const id of previous ?? []) {
			if (current.has(id)) continue;
			this.release(editor, id);
		}
		if (current.size > 0) this.appliedByEditor.set(editor, current);
		else this.appliedByEditor.delete(editor);
	}

	/** 清空某个编辑器的全部装饰。 */
	clear(editor: vscode.TextEditor): void {
		const applied = this.appliedByEditor.get(editor);
		if (!applied) return;
		for (const id of applied) this.release(editor, id);
		this.appliedByEditor.delete(editor);
	}

	forget(documentUri: string): void {
		for (const editor of this.appliedByEditor.keys()) {
			if (editor.document.uri.toString() === documentUri) this.clear(editor);
		}
	}

	retainVisible(editors: readonly vscode.TextEditor[]): void {
		const visible = new Set(editors);
		for (const editor of this.appliedByEditor.keys()) {
			if (!visible.has(editor)) this.clear(editor);
		}
	}

	dispose(): void {
		for (const { type } of this.types.values()) type.dispose();
		this.types.clear();
		this.appliedByEditor.clear();
	}
}

export { keyOf as decorationKeyString };
