/**
 * Hover Provider。
 *
 * 使用共享索引获取跨行颜色和变量上下文。
 */
import * as vscode from "vscode";

import { isDocumentHidden } from "../../configuration/disable-gate.js";
import type { RuntimeConfiguration } from "../../configuration/load.js";
import type { DocumentIndexManager } from "../../index/document-index-manager.js";

import { renderHover } from "./info-renderer.js";

export class ColorHoverProvider implements vscode.HoverProvider {
	constructor(
		private readonly manager: DocumentIndexManager,
		private readonly getConfig: (document: vscode.TextDocument) => RuntimeConfiguration
	) {}

	async provideHover(
		document: vscode.TextDocument,
		position: vscode.Position,
		token?: vscode.CancellationToken
	): Promise<vscode.Hover | undefined> {
		const config = this.getConfig(document);
		if (isDocumentHidden(document, config) || !config.infoEnabled) return undefined;

		const offset = document.offsetAt(position);
		const version = document.version;
		const snapshot = await this.manager.ensure(document);
		const index = this.manager.indexOf(document);
		if (
			!snapshot ||
			index?.current !== snapshot ||
			document.version !== version ||
			token?.isCancellationRequested
		)
			return undefined;
		const match = index.findAtOffset(offset);
		if (!match) return undefined;

		const range = new vscode.Range(
			document.positionAt(match.range.start),
			document.positionAt(match.range.end)
		);
		return new vscode.Hover(renderHover(match, config), range);
	}
}
