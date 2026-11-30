import { expect, it, vi } from "vitest";

vi.mock("vscode", () => ({
	DecorationRangeBehavior: { ClosedClosed: 1 },
	OverviewRulerLane: { Right: 4 },
	window: { createTextEditorDecorationType: vi.fn(() => ({ dispose: vi.fn() })) },
}));

import * as vscode from "vscode";
import {
	DecorationManager,
	type DecorationKey,
} from "../../src/features/highlight/decoration-manager.js";

it("分屏各自清除旧装饰, 最后一个引用移除时释放类型", () => {
	const manager = new DecorationManager();
	const document = { uri: { toString: () => "file:///work/example.css" } };
	const first = { document, setDecorations: vi.fn() };
	const second = { document, setDecorations: vi.fn() };
	const key: DecorationKey = { cssColor: "red", markerType: "background", markRuler: false };
	const groups = new Map([["red", { key, ranges: [{ start: 1, end: 2 } as never] }]]);
	manager.apply(first as never, groups);
	manager.apply(second as never, groups);
	const type = vi.mocked(vscode.window.createTextEditorDecorationType).mock.results[0].value;
	expect(manager.typeCount).toBe(1);
	manager.apply(first as never, new Map());
	expect(first.setDecorations).toHaveBeenLastCalledWith(type, []);
	expect(type.dispose).not.toHaveBeenCalled();
	manager.apply(second as never, new Map());
	expect(second.setDecorations).toHaveBeenLastCalledWith(type, []);
	expect(type.dispose).toHaveBeenCalledOnce();
	expect(manager.typeCount).toBe(0);
	manager.dispose();
});
