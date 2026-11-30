/**
 * Hover 渲染的元信息行。
 *
 * `renderHover` 只用到 `MarkdownString` 与 `l10n.t`, 这里打桩这两个, 其余保持未定义以暴露意外依赖。
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({
	MarkdownString: class {
		value = "";
		supportHtml = true;
		isTrusted = true;
		appendMarkdown(text: string) {
			this.value += text;
			return this;
		}
	},
	Position: class {
		constructor(
			public readonly line: number,
			public readonly character: number
		) {}
	},
	Range: class {
		constructor(
			public readonly start: { line: number; character: number },
			public readonly end: { line: number; character: number }
		) {}
	},
	Hover: class {
		constructor(
			public readonly contents: unknown,
			public readonly range?: unknown
		) {}
	},
	l10n: { t: (text: string) => text },
}));

import type { RuntimeConfiguration } from "../../src/configuration/load.js";
import type { ColorMatch } from "../../src/core/types.js";
import { ColorHoverProvider } from "../../src/features/info/hover-provider.js";
import { DocumentColorIndex } from "../../src/index/document-color-index.js";
import { scanOptionsFor } from "../../src/index/document-index-manager.js";
import { RUNTIME_STRINGS } from "../../src/l10n/runtime-strings.js";

type RenderHover = (typeof import("../../src/features/info/info-renderer.js"))["renderHover"];

let renderHover: RenderHover;

beforeAll(async () => {
	({ renderHover } = await import("../../src/features/info/info-renderer.js"));
});

const CONFIG = {
	fields: ["source", "spec-level"],
	excludedFields: [],
	cssColorHdr: false,
	infoShowSpecLevel: true,
	infoShowDiagnostics: true,
	infoPreviewSize: "small",
	infoPreviewShape: "square",
	precision: 3,
	hexCase: "lower",
	convertSyntax: "modern",
	gamutMapping: "css",
	hdrToneMapping: "clip",
} as unknown as RuntimeConfiguration;

const SPEC_LABEL = `**${RUNTIME_STRINGS["field.spec-level"]}**`;

function hoverOf(match: ColorMatch): string {
	return (renderHover(match, CONFIG) as unknown as { value: string }).value;
}

const AMBIGUOUS: ColorMatch = {
	raw: "var(--surface)",
	range: { start: 0, end: 14 },
	syntax: "css-variable",
	experimental: false,
	resolution: "contextual",
	contextual: {
		reason: "css-variable",
		dependsOn: "--surface",
		branches: [
			{ label: ":root", raw: "#ffffff" },
			{ label: "@media (prefers-color-scheme: dark) › :root", raw: "#000000" },
		],
	},
	diagnostics: [],
};

describe("Hover 的 Specification 行", () => {
	it("没有规范层级的 match 不显示这一行", () => {
		const value = hoverOf(AMBIGUOUS);
		expect(value).toContain("`#ffffff`");
		expect(value).not.toContain(SPEC_LABEL);
	});

	it("有规范层级时照常显示", () => {
		const value = hoverOf({ ...AMBIGUOUS, specLevel: "color-3" });
		expect(value).toContain(`${SPEC_LABEL}: ${RUNTIME_STRINGS["spec.color-3"]}`);
	});
});

describe("previewSvgDataUri", () => {
	it("在没有 Buffer 的环境 (Web 宿主) 仍能生成 data URI", async () => {
		// 回归: 此前用 Node 的 Buffer 做 base64, Web Extension Host 抛 ReferenceError。
		vi.stubGlobal("Buffer", undefined);
		try {
			const { previewSvgDataUri } = await import("../../src/features/info/info-renderer.js");
			const uri = previewSvgDataUri("rgba(255, 0, 0, 1)", { size: "small", shape: "square" });
			expect(uri?.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
			const svg = decodeURIComponent(uri!.slice(uri!.indexOf(",") + 1));
			expect(svg).toContain('fill="rgba(255, 0, 0, 1)"');
			expect(svg.startsWith("<svg")).toBe(true);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("不安全的颜色串被拒绝", async () => {
		const { previewSvgDataUri, isSafeCssColor } =
			await import("../../src/features/info/info-renderer.js");
		expect(isSafeCssColor(`rgba(0, 0, 0, 1); url(javascript:x)`)).toBe(false);
		expect(
			previewSvgDataUri(`rgba(0, 0, 0, 1); url(javascript:x)`, {
				size: "small",
				shape: "square",
			})
		).toBeUndefined();
	});
});

const PROVIDER_CONFIG = {
	...CONFIG,
	enabled: true,
	infoEnabled: true,
	maxFileSizeMb: 5,
	disabledFileNames: [],
	disabledLanguageIds: [],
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

describe("Hover 的索引新鲜度", () => {
	interface PositionLike {
		line: number;
		character: number;
	}

	function documentStub(text: string, version: number) {
		return {
			version,
			languageId: "css",
			uri: { scheme: "file", path: "/w/a.css" },
			getText: () => text,
			lineCount: 1,
			offsetAt: (position: PositionLike) =>
				position.line === 0 ? position.character : text.length,
			positionAt: (offset: number): PositionLike => ({ line: 0, character: offset }),
			lineAt: (line: number) => ({
				text: text.split("\n")[line] ?? "",
				range: { start: { line, character: 0 }, end: { line, character: text.length } },
			}),
		} as unknown as import("vscode").TextDocument;
	}

	function indexManager(index: DocumentColorIndex) {
		return {
			indexOf: () => index,
			ensure: async (document: import("vscode").TextDocument) =>
				index.ensure(
					document.getText(),
					{
						documentVersion: document.version,
						configDigest: "",
						variableContextVersion: 1,
					},
					scanOptionsFor({ ...PROVIDER_CONFIG, variablesResolve: true }, "css", {
						resolveVariable: () => ({ kind: "resolved", rawValue: "18 52 86" }),
					})
				),
		} as unknown as import("../../src/index/document-index-manager.js").DocumentIndexManager;
	}

	it("索引过期时使用当前完整快照, 保留跨行变量上下文", async () => {
		const index = new DocumentColorIndex();
		const manager = indexManager(index);
		await manager.ensure(documentStub("red", 1));
		const provider = new ColorHoverProvider(manager, () => PROVIDER_CONFIG);
		const text = "rgb(\nvar(--channels) / 0.5\n)";
		const hover = await provider.provideHover(documentStub(text, 2), {
			line: 0,
			character: 2,
		} as unknown as import("vscode").Position);
		expect(hover).toBeDefined();
		const rendered = (hover as unknown as { contents: { value: string } }).contents.value;
		expect(rendered).toContain(text);
		expect(rendered).not.toContain("`red`");
	});

	it("索引新鲜且没有命中时不给 Hover", async () => {
		const manager = indexManager(new DocumentColorIndex());
		const provider = new ColorHoverProvider(manager, () => PROVIDER_CONFIG);
		const hover = await provider.provideHover(documentStub("color: revert", 2), {
			line: 0,
			character: 5,
		} as unknown as import("vscode").Position);
		expect(hover).toBeUndefined();
	});
});
