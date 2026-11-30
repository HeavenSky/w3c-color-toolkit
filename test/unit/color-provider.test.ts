import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({
	Range: class {
		constructor(
			public start: unknown,
			public end: unknown
		) {}
	},
	Color: class {
		constructor(
			public red: number,
			public green: number,
			public blue: number,
			public alpha: number
		) {}
	},
	ColorPresentation: class {
		constructor(public label: string) {}
	},
	ColorInformation: class {
		constructor(
			public range: unknown,
			public color: unknown
		) {}
	},
	EventEmitter: class {
		event = vi.fn();
		fire() {}
		dispose() {}
	},
	Uri: { parse: (uri: string) => ({ path: new URL(uri).pathname, toString: () => uri }) },
	commands: { executeCommand: vi.fn(async () => []) },
	extensions: {
		all: [],
		getExtension: () => ({ isActive: true }),
		onDidChange: vi.fn(() => ({ dispose() {} })),
	},
	languages: { registerColorProvider: vi.fn(() => ({ dispose: vi.fn() })) },
	window: { visibleTextEditors: [] },
	workspace: {
		getConfiguration: () => ({ get: (_: string, fallback: unknown) => fallback }),
		getWorkspaceFolder: (uri: { path: string }) => ({
			uri: { toString: () => `file:///${uri.path.split("/")[1]}` },
		}),
	},
}));

import * as vscode from "vscode";

import { collectStylesheet } from "../../src/adapters/variable-definitions.js";
import { emptySymbols } from "../../src/adapters/variable-resolver.js";
import type { RuntimeConfiguration } from "../../src/configuration/load.js";
import { ColorSwatchProvider } from "../../src/features/picker/color-provider.js";
import { DocumentIndexManager } from "../../src/index/document-index-manager.js";
import type { Logger } from "../../src/logging/output-channel.js";

const CONFIG = {
	enabled: true,
	disabledFileNames: [],
	disabledLanguageIds: [],
	maxFileSizeMb: 5,
	matchWords: "css-like",
	maxMatchesPerDocument: 600,
	colorPickerMode: "dedupe",
	colorPickerDedupeLanguages: [],
	fields: null,
	excludedFields: [],
	precision: 4,
	hexAlphaOrder: "rgba",
	hexCase: "lower",
	convertSyntax: "modern",
	gamutMapping: "css",
	hdrToneMapping: "none",
	contextualPreview: "off",
} as unknown as RuntimeConfiguration;

function mockDocument(text: string, path = "/a/theme.css") {
	const state = {
		version: 1,
		isClosed: false,
		languageId: "css",
		uri: { scheme: "file", path, fsPath: path, toString: () => `file://${path}` },
		getText: (range?: { start: { character: number }; end: { character: number } }) =>
			range ? text.slice(range.start.character, range.end.character) : text,
		lineCount: 1,
		lineAt: () => ({ range: { end: { character: text.length } } }),
		offsetAt: ({ character }: { character: number }) => character,
		positionAt: (character: number) => ({ line: 0, character }),
	};
	return { state, document: state as unknown as vscode.TextDocument };
}

const logger = { warnOnce: vi.fn(), resetOnce: vi.fn() } as unknown as Logger;

describe("色块提供器", () => {
	beforeEach(() => {
		vi.mocked(vscode.commands.executeCommand).mockReset().mockResolvedValue([]);
		vi.mocked(vscode.languages.registerColorProvider).mockClear();
	});

	it("文档索引按配置扫描 Sass 的缩进注释, 保留注释后的有效变量引用", async () => {
		const text = [
			"$tone: #123456",
			"// silent note",
			"  color: $tone",
			"/* loud note",
			"  color: $tone",
			".card",
			"  color: $tone",
		].join("\n");
		const { document, state } = mockDocument(text, "/a/theme.sass");
		state.languageId = "sass";
		const { definitions } = collectStylesheet({
			uri: document.uri.toString(),
			languageId: "sass",
			getText: () => text,
		});
		let scanComments = false;
		const manager = new DocumentIndexManager(
			() => ({ ...CONFIG, variablesResolve: true, scanComments }),
			logger,
			() => ({ ...emptySymbols(), definitions: new Map([["$tone", definitions]]) })
		);
		try {
			const references = async () =>
				(await manager.ensure(document))?.matches.filter(
					match => match.resolvedVia?.variable === "$tone"
				);
			expect((await references())?.map(match => match.range.start)).toEqual([
				text.lastIndexOf("$tone"),
			]);
			scanComments = true;
			expect(await references()).toHaveLength(3);
		} finally {
			manager.dispose();
		}
	});

	it("只注册适用文档, 文件隐身和关闭时解除注册", () => {
		const { document } = mockDocument("a { color: #ff8800; }");
		let config = CONFIG;
		const manager = new DocumentIndexManager(() => config, logger, emptySymbols);
		const provider = new ColorSwatchProvider(manager, () => config, logger);
		config = { ...CONFIG, colorPickerMode: "off" };
		provider.syncDocument(document);
		expect(vscode.languages.registerColorProvider).not.toHaveBeenCalled();

		config = CONFIG;
		provider.syncDocument(document);
		provider.syncDocument(document);
		expect(vscode.languages.registerColorProvider).toHaveBeenCalledOnce();
		expect(vscode.languages.registerColorProvider).toHaveBeenCalledWith(
			{ scheme: "file", language: "css", pattern: "/a/theme.css" },
			provider
		);
		const registration = vi.mocked(vscode.languages.registerColorProvider).mock.results[0]
			.value;
		config = { ...CONFIG, disabledFileNames: ["theme.css"] };
		provider.syncDocument(document);
		expect(registration.dispose).toHaveBeenCalledOnce();
		provider.dispose();
		manager.dispose();
	});

	it("探测跨 await 后舍弃旧版本, 重开同 URI 或扩展变化会重新探测", async () => {
		const { document, state } = mockDocument("a { color: #ff8800; }");
		const manager = new DocumentIndexManager(() => CONFIG, logger, emptySymbols);
		const provider = new ColorSwatchProvider(manager, () => CONFIG, logger);
		let complete!: (value: never[]) => void;
		vi.mocked(vscode.commands.executeCommand).mockImplementationOnce(
			() =>
				new Promise(resolve => {
					complete = resolve;
				})
		);
		const stale = provider.provideDocumentColors(document);
		await new Promise(resolve => setImmediate(resolve));
		state.version += 1;
		complete([]);
		expect(await stale).toBeUndefined();
		expect(await provider.provideDocumentColors(document)).toHaveLength(1);
		expect(await provider.provideDocumentColors(document)).toHaveLength(1);
		expect(vscode.commands.executeCommand).toHaveBeenCalledTimes(2);

		provider.forget(document);
		manager.releaseDocument(document);
		const next = mockDocument("a { color: #ff8800; }");
		next.state.version = state.version;
		const reopened = next.document;
		expect(await provider.provideDocumentColors(reopened)).toHaveLength(1);
		const onChange = vi.mocked(vscode.extensions.onDidChange).mock.lastCall![0];
		onChange();
		expect(await provider.provideDocumentColors(reopened)).toHaveLength(1);
		expect(vscode.commands.executeCommand).toHaveBeenCalledTimes(4);
		provider.dispose();
		manager.dispose();
	});

	it("只给快照中完整且版本一致的范围提供写回候选", async () => {
		const { document, state } = mockDocument("a { color: #ff8800; }");
		const manager = new DocumentIndexManager(() => CONFIG, logger, emptySymbols);
		const provider = new ColorSwatchProvider(manager, () => CONFIG, logger);
		const swatch = (await provider.provideDocumentColors(document))?.[0];
		expect(swatch).toBeDefined();
		expect(
			provider.provideColorPresentations(swatch!.color, {
				document,
				range: swatch!.range,
			})?.[0]?.label
		).toBe("#ff8800");
		const incomplete = new vscode.Range(swatch!.range.start, document.positionAt(13));
		expect(
			provider.provideColorPresentations(swatch!.color, { document, range: incomplete })
		).toBeUndefined();
		state.version += 1;
		expect(
			provider.provideColorPresentations(swatch!.color, { document, range: swatch!.range })
		).toBeUndefined();
		provider.dispose();
		manager.dispose();
	});

	it("颜色配置文件跟随工作区和当前文档的 Hex alpha 顺序", async () => {
		const first = mockDocument("color(--brand 1 0 0)", "/a/current.css").document;
		const other = mockDocument("color(--brand 1 0 0)", "/b/current.css").document;
		const argb = mockDocument("color(--brand 1 0 0)", "/a/argb.css").document;
		const config = (document: vscode.TextDocument): RuntimeConfiguration => ({
			...CONFIG,
			hexAlphaOrder: document === argb ? "argb" : "rgba",
		});
		const profilesByName = new Map([
			[
				"--brand",
				[
					{ uri: "file:///a/profile.css", rawValue: "#ff880080" },
					{ uri: "file:///b/profile.css", rawValue: "#00ff00" },
				],
			],
		]);
		const manager = new DocumentIndexManager(config, logger, () => ({
			...emptySymbols(1),
			profilesByName,
		}));
		const rgba = await manager.ensure(first);
		const otherRoot = await manager.ensure(other);
		const alphaFirst = await manager.ensure(argb);
		expect(rgba?.matches[0].resolved?.alpha).toBeCloseTo(0.502, 3);
		expect(otherRoot?.matches[0].resolved?.originalChannels).toEqual([0, 1, 0]);
		expect(alphaFirst?.matches[0].resolved?.alpha).toBe(1);
		manager.dispose();
	});
});
