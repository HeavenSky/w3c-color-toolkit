/** 工作区样式 watcher 的排除范围, 包含多根工作区与工作区外同名祖先目录。 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({
	workspace: { getWorkspaceFolder: vi.fn(), createFileSystemWatcher: vi.fn() },
}));

import * as vscode from "vscode";

import { createStyleFileSource } from "../../src/adapters/workspace-file-reader.js";
import type { StyleFileEvent } from "../../src/adapters/types.js";

function uriAt(path: string): vscode.Uri {
	return { path, toString: () => `file://${path}` } as vscode.Uri;
}

describe("watcher 的目录排除", () => {
	let emitCreate: (uri: vscode.Uri) => void;
	let emitChange: (uri: vscode.Uri) => void;
	let emitDelete: (uri: vscode.Uri) => void;
	const roots = ["/home/user/build/project", "/home/user/other", "/"];

	beforeEach(() => {
		vi.mocked(vscode.workspace.getWorkspaceFolder).mockImplementation(uri => {
			const root = roots.find(path => path === "/" || uri.path.startsWith(`${path}/`))!;
			return { uri: uriAt(root), name: "workspace", index: 0 };
		});
		vi.mocked(vscode.workspace.createFileSystemWatcher).mockImplementation(() => ({
			onDidCreate: listener => {
				emitCreate = listener;
				return { dispose() {} };
			},
			onDidChange: listener => {
				emitChange = listener;
				return { dispose() {} };
			},
			onDidDelete: listener => {
				emitDelete = listener;
				return { dispose() {} };
			},
			dispose() {},
			ignoreCreateEvents: false,
			ignoreChangeEvents: false,
			ignoreDeleteEvents: false,
		}));
	});

	it("工作区外的 build 目录不屏蔽创建, 修改和删除事件", () => {
		const events: StyleFileEvent[] = [];
		const stop = createStyleFileSource().watch(["**/*.css"], event => events.push(event));
		const uri = uriAt(`${roots[0]}/src/a.css`);
		emitCreate(uri);
		emitChange(uri);
		emitDelete(uri);
		expect(events.map(event => event.kind)).toEqual(["upsert", "upsert", "delete"]);
		stop();
	});

	it("按各自工作区的相对路径排除生成目录", () => {
		const events: StyleFileEvent[] = [];
		const stop = createStyleFileSource().watch(["**/*.css"], event => events.push(event));
		for (const root of roots) {
			for (const dir of [
				"node_modules",
				"dist",
				"out",
				"build",
				"coverage",
				".git",
				".next",
				".nuxt",
				".svelte-kit",
			]) {
				const uri = uriAt(`${root === "/" ? "" : root}/${dir}/a.css`);
				emitCreate(uri);
				emitChange(uri);
				emitDelete(uri);
			}
		}
		expect(events).toEqual([]);
		stop();
	});
});
