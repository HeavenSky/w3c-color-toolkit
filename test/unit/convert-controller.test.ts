/**
 * 转换控制器的多选区契约。
 *
 * 这里锁定"全有或全无": 任一选区 (包括未命中颜色的空光标) 失败时整次写入被拒绝,
 * 不产生部分改写。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({
	Position: class {
		constructor(
			public readonly line: number,
			public readonly character: number
		) {}
	},
	Range: class {
		constructor(
			public readonly start: unknown,
			public readonly end: unknown
		) {}
	},
	window: {
		showInformationMessage: vi.fn(async () => undefined),
		showWarningMessage: vi.fn(async () => undefined),
	},
	env: { clipboard: { writeText: vi.fn(async () => undefined) } },
	l10n: { t: (template: string) => template },
}));

import * as vscode from "vscode";

import type { RuntimeConfiguration } from "../../src/configuration/load.js";
import type { ColorMatch } from "../../src/core/types.js";
import { ConvertController } from "../../src/features/convert/convert-controller.js";
import { writableMatchCheck } from "../../src/features/convert/writable-match.js";
import type { DocumentIndexManager } from "../../src/index/document-index-manager.js";
import type { Logger } from "../../src/logging/output-channel.js";

import { resolvedOf } from "./helpers.js";

const CONFIG = {
	enabled: true,
	infoEnabled: true,
	convertEnabled: true,
	maxFileSizeMb: 5,
	disabledFileNames: [],
	disabledLanguageIds: [],
	precision: 3,
	hexCase: "lower",
	convertSyntax: "modern",
	gamutMapping: "css",
	missingComponentLoss: "confirm",
	alphaLoss: "confirm",
	namedColorFallback: "reject",
	matchWords: "css-like",
	scanComments: true,
	scanStrings: true,
	maxMatchesPerDocument: 1000,
	cssColor6: false,
	cssColorHdr: false,
	contextualPreview: "off",
	hdrAssumedHeadroom: 0,
	hexAlphaOrder: "rgba",
	variablesResolve: false,
	variablesLanguageIds: null,
	maxResolveDepth: 20,
} as unknown as RuntimeConfiguration;

const TEXT = "a { color: #ff8800 }";
const COLOR_OFFSET = TEXT.indexOf("#");

function documentStub(text: string) {
	return {
		version: 1,
		languageId: "css",
		uri: { scheme: "file", path: "/w/a.css" },
		getText: () => text,
		lineCount: 1,
		offsetAt: (position: { line: number; character: number }) =>
			position.line === 0 ? position.character : text.length,
		positionAt: (offset: number) => ({ line: 0, character: offset }),
		lineAt: (line: number) => ({
			text: text.split("\n")[line] ?? "",
			range: { start: { line, character: 0 }, end: { line, character: text.length } },
		}),
	} as unknown as import("vscode").TextDocument;
}

function cursorAt(character: number) {
	return {
		isEmpty: true,
		active: { line: 0, character },
		start: { line: 0, character },
		end: { line: 0, character },
	};
}

function editorOf(selections: readonly ReturnType<typeof cursorAt>[], text = TEXT) {
	interface ReplaceRecord {
		range: { start: { character: number }; end: { character: number } };
		text: string;
	}
	const replaces: ReplaceRecord[] = [];
	const editor = {
		document: documentStub(text),
		selections,
		edit: vi.fn(
			async (apply: (builder: { replace: (range: never, text: string) => void }) => void) => {
				apply({ replace: (range, text) => replaces.push({ range: range as never, text }) });
				return true;
			}
		),
	};
	return { editor, replaces };
}

function managerWith(index: {
	findAtOffset: (offset: number) => ColorMatch | undefined;
}): DocumentIndexManager {
	const current = { documentVersion: 1 };
	return {
		ensure: async () => current,
		indexOf: () => ({ ...index, current }),
	} as unknown as DocumentIndexManager;
}

function colorMatch(): ColorMatch {
	const parsed = resolvedOf("#ff8800");
	return {
		raw: "#ff8800",
		range: { start: COLOR_OFFSET, end: COLOR_OFFSET + "#ff8800".length },
		syntax: "hex",
		specLevel: "color-4",
		experimental: false,
		resolution: "resolved",
		resolved: parsed,
		diagnostics: [],
	};
}

it.each([
	["sass", ".red\n  color: color-mix(in srgb, #ff8800, /* #ff8800 */ blue)"],
	["scss", ".red { color: #ff8800; // color: #ff8800\n}"],
	["css", ".red { color: #ff8800; /* color: #ff8800 */ }"],
])("%s 只允许在声明值中写入, 保护选择器和注释范围", (language, text) => {
	const allows = writableMatchCheck(text, language);
	const colorAt = (start: number) => ({
		...colorMatch(),
		range: { start, end: start + "#ff8800".length },
	});
	expect(allows(colorAt(text.indexOf("#ff8800")))).toBe(true);
	expect(allows(colorAt(text.lastIndexOf("#ff8800")))).toBe(false);
	expect(allows({ ...colorMatch(), raw: "red", range: { start: 1, end: 4 } })).toBe(false);
});

function controllerWith(
	manager: DocumentIndexManager,
	config: RuntimeConfiguration = CONFIG
): ConvertController {
	const logger = { report: vi.fn() } as unknown as Logger;
	return new ConvertController(manager, () => config, logger, {
		get: () => undefined,
		update: async () => undefined,
	} as unknown as import("vscode").Memento);
}

describe("多光标转换的全有或全无", () => {
	beforeEach(() => {
		(vscode.window.showWarningMessage as unknown as ReturnType<typeof vi.fn>).mockClear();
		vi.mocked(vscode.env.clipboard.writeText).mockClear();
	});

	it("未命中颜色的空选区记为失败, 阻断整次写入", async () => {
		// 回归: 此前未命中的空光标被静默丢弃, 剩余颜色仍被改写。
		const controller = controllerWith(
			managerWith({
				findAtOffset: offset => (offset === COLOR_OFFSET ? colorMatch() : undefined),
			})
		);
		const { editor } = editorOf([cursorAt(COLOR_OFFSET), cursorAt(2)]);

		await controller.convertTo(editor as never, "hex");

		expect(editor.edit).not.toHaveBeenCalled();
		expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1);
	});

	it("两个光标命中同一颜色时合并为一次写入", async () => {
		const controller = controllerWith(managerWith({ findAtOffset: () => colorMatch() }));
		const { editor, replaces } = editorOf([cursorAt(COLOR_OFFSET), cursorAt(COLOR_OFFSET + 2)]);

		await controller.convertTo(editor as never, "hex");

		expect(editor.edit).toHaveBeenCalledTimes(1);
		expect(replaces).toHaveLength(1);
		expect(replaces[0].text).toBe("#ff8800");
		expect(replaces[0].range.start.character).toBe(COLOR_OFFSET);
	});

	it("转换输出使用文档配置的 ARGB 顺序", async () => {
		const match = { ...colorMatch(), resolved: resolvedOf("rgb(255 0 0 / 0.5)") };
		const controller = controllerWith(managerWith({ findAtOffset: () => match }), {
			...CONFIG,
			hexAlphaOrder: "argb",
		});
		const { editor, replaces } = editorOf([cursorAt(COLOR_OFFSET)]);

		await controller.convertTo(editor as never, "hex");

		expect(replaces.map(edit => edit.text)).toEqual(["#80ff0000"]);
	});

	it("确认期间文档更新时放弃计划", async () => {
		const match = { ...colorMatch(), resolved: resolvedOf("rgb(255 0 0 / 0.5)") };
		const controller = controllerWith(managerWith({ findAtOffset: () => match }));
		const { editor } = editorOf([cursorAt(COLOR_OFFSET)]);
		vi.mocked(vscode.window.showWarningMessage).mockImplementationOnce(async () => {
			Object.assign(editor.document, { version: 2 });
			return "Convert" as never;
		});
		await controller.convertTo(editor as never, "named-color");
		expect(editor.edit).not.toHaveBeenCalled();
		expect(vscode.window.showWarningMessage).toHaveBeenLastCalledWith(
			"The document changed. Select the colors again and retry."
		);
	});

	it("宿主拒绝编辑时提示失败", async () => {
		const controller = controllerWith(managerWith({ findAtOffset: colorMatch }));
		const { editor } = editorOf([cursorAt(COLOR_OFFSET)]);
		editor.edit.mockResolvedValueOnce(false);
		await controller.convertTo(editor as never, "hex");
		expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
			"The editor could not apply the color conversion. Try again."
		);
	});

	it("内外层颜色重叠时提示重新选择, 整批不写入", async () => {
		const raw = "color-mix(in srgb, red, blue)";
		const text = `a { color: ${raw}; }`;
		const start = text.indexOf(raw);
		const inner = text.indexOf("red");
		const outer = { ...colorMatch(), raw, range: { start, end: start + raw.length } };
		const nested = {
			...colorMatch(),
			raw: "red",
			resolved: resolvedOf("red"),
			range: { start: inner, end: inner + 3 },
		};
		const controller = controllerWith(
			managerWith({ findAtOffset: offset => (offset === inner ? nested : outer) })
		);
		const { editor } = editorOf([cursorAt(start), cursorAt(inner)], text);
		await controller.convertTo(editor as never, "hex");
		expect(editor.edit).not.toHaveBeenCalled();
		expect(vscode.window.showWarningMessage).toHaveBeenLastCalledWith(
			"The selected colors overlap. Select separate color ranges and retry."
		);
	});

	it.each([".red { color: blue }", "a { color: rgb(1 2 3"])(
		"拒绝改写未完成的表达式或选择器 %s",
		async text => {
			const raw = text.startsWith(".") ? "red" : "rgb(1 2 3";
			const start = text.indexOf(raw);
			const match = { ...colorMatch(), raw, range: { start, end: start + raw.length } };
			const controller = controllerWith(managerWith({ findAtOffset: () => match }));
			const { editor } = editorOf([cursorAt(start)], text);
			await controller.convertTo(editor as never, "hex");
			expect(editor.edit).not.toHaveBeenCalled();
			expect(vscode.window.showWarningMessage).toHaveBeenCalled();
		}
	);

	it("复制复用确认和全选区验证", async () => {
		const match = { ...colorMatch(), resolved: resolvedOf("rgb(255 0 0 / 0.5)") };
		const controller = controllerWith(
			managerWith({ findAtOffset: offset => (offset === COLOR_OFFSET ? match : undefined) })
		);
		const single = editorOf([cursorAt(COLOR_OFFSET)]);
		await controller.copy(single.editor as never, "named-color");
		expect(vscode.window.showWarningMessage).toHaveBeenCalled();
		expect(vscode.env.clipboard.writeText).not.toHaveBeenCalled();
		vi.mocked(vscode.window.showWarningMessage).mockResolvedValueOnce("Convert" as never);
		await controller.copy(single.editor as never, "named-color");
		expect(vscode.env.clipboard.writeText).toHaveBeenCalledWith("red");
		vi.mocked(vscode.env.clipboard.writeText).mockClear();
		const mixed = editorOf([cursorAt(COLOR_OFFSET), cursorAt(1)]);
		await controller.copy(mixed.editor as never, "named-color");
		expect(vscode.env.clipboard.writeText).not.toHaveBeenCalled();
	});
});
