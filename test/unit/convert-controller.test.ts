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
const COLOR_OFFSET = 10;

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

function editorOf(selections: readonly ReturnType<typeof cursorAt>[]) {
	interface ReplaceRecord {
		range: { start: { character: number }; end: { character: number } };
		text: string;
	}
	const replaces: ReplaceRecord[] = [];
	const editor = {
		document: documentStub(TEXT),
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
	return { ensure: () => undefined, indexOf: () => index } as unknown as DocumentIndexManager;
}

function colorMatch(): ColorMatch {
	const parsed = resolvedOf("#ff8800");
	return {
		raw: "#ff8800",
		range: { start: COLOR_OFFSET, end: COLOR_OFFSET + 8 },
		syntax: "hex",
		specLevel: "color-4",
		experimental: false,
		resolution: "resolved",
		resolved: parsed,
		diagnostics: [],
	};
}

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

	it("全部选区命中时执行一次整批写入", async () => {
		const controller = controllerWith(managerWith({ findAtOffset: () => colorMatch() }));
		const { editor, replaces } = editorOf([cursorAt(COLOR_OFFSET), cursorAt(COLOR_OFFSET + 2)]);

		await controller.convertTo(editor as never, "hex");

		expect(editor.edit).toHaveBeenCalledTimes(1);
		expect(replaces).toHaveLength(2);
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
});
