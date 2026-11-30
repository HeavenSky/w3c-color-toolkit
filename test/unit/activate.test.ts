/** 激活层的配置接线: 变量发现参数变化必须更新真实索引与 watcher。 */
import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({
	workspace: {
		textDocuments: [],
		onDidChangeTextDocument: vi.fn(() => ({ dispose() {} })),
		onDidOpenTextDocument: vi.fn(() => ({ dispose() {} })),
		onDidCloseTextDocument: vi.fn(() => ({ dispose() {} })),
		onDidChangeConfiguration: vi.fn(() => ({ dispose() {} })),
		onDidChangeWorkspaceFolders: vi.fn(() => ({ dispose() {} })),
		onDidGrantWorkspaceTrust: vi.fn(() => ({ dispose() {} })),
	},
	window: {
		onDidChangeActiveColorTheme: () => ({ dispose() {} }),
		onDidChangeActiveTextEditor: () => ({ dispose() {} }),
	},
	languages: {
		registerHoverProvider: () => ({ dispose() {} }),
		registerColorProvider: () => ({ dispose() {} }),
	},
}));
vi.mock("../../src/configuration/load.js", () => ({ loadConfiguration: vi.fn() }));
vi.mock("../../src/commands/register.js", () => ({
	registerCommands: () => [],
	syncHdrContextKey: async () => undefined,
}));
vi.mock("../../src/features/coexistence/conflict-notice.js", () => ({
	maybeNotifyCoexistence: async () => undefined,
}));
vi.mock("../../src/features/highlight/highlight-controller.js", () => ({
	HighlightController: class {
		renderVisible() {}
		clearAll() {}
		dispose() {}
	},
}));
vi.mock("../../src/features/convert/convert-controller.js", () => ({
	ConvertController: class {},
}));
vi.mock("../../src/features/info/hover-provider.js", () => ({ ColorHoverProvider: class {} }));
vi.mock("../../src/features/picker/color-provider.js", () => ({
	ColorSwatchProvider: class {
		invalidateProbes() {}
		dispose() {}
	},
}));
vi.mock("../../src/index/document-index-manager.js", () => ({
	DocumentIndexManager: class {
		invalidateAll() {}
		dispose() {}
	},
}));
vi.mock("../../src/logging/output-channel.js", () => ({
	Logger: class {
		setLevel() {}
		info() {}
		warnOnce() {}
		dispose() {}
	},
}));

import * as vscode from "vscode";

import { activateShared } from "../../src/activate.js";
import { loadConfiguration, type RuntimeConfiguration } from "../../src/configuration/load.js";
import { ADVANCED_KEY, CONFIG_SECTION } from "../../src/configuration/schema.js";

describe("变量发现配置变更", () => {
	it("注册的 advanced 对象变更后更新索引并替换旧 watcher", async () => {
		const initial = {
			variablesLookupGlobs: ["**/*.css"],
			maxIndexedFiles: 10,
			logLevel: "off",
			disabledFileNames: [],
			disabledLanguageIds: [],
			advanced: { issues: [] },
		} as unknown as RuntimeConfiguration;
		vi.mocked(loadConfiguration).mockReturnValue(initial);
		const unwatch = vi.fn();
		const source = {
			list: vi.fn(async () => ({ uris: [], truncated: false })),
			read: async () => undefined,
			resolveImport: () => [],
			watch: vi.fn(() => unwatch),
		};
		const subscriptions: vscode.Disposable[] = [];
		activateShared({ subscriptions } as vscode.ExtensionContext, {
			hostKind: "node",
			createStyleFileSource: () => source,
		});
		try {
			expect(source.list).toHaveBeenLastCalledWith(["**/*.css"], 10);
			await new Promise(resolve => setImmediate(resolve));
			vi.mocked(loadConfiguration).mockReturnValue({
				...initial,
				variablesLookupGlobs: ["tokens/**/*.scss"],
				maxIndexedFiles: 2,
			});
			const onChange = vi.mocked(vscode.workspace.onDidChangeConfiguration).mock.lastCall![0];
			await onChange({
				affectsConfiguration: section =>
					section === CONFIG_SECTION || section === `${CONFIG_SECTION}.${ADVANCED_KEY}`,
			});
			expect(source.list).toHaveBeenLastCalledWith(["tokens/**/*.scss"], 2);
			expect(source.watch).toHaveBeenLastCalledWith(
				["tokens/**/*.scss"],
				expect.any(Function)
			);
			expect(unwatch).toHaveBeenCalledTimes(1);
			await new Promise(resolve => setImmediate(resolve));
		} finally {
			for (const subscription of subscriptions.reverse()) subscription.dispose();
		}
	});
});
