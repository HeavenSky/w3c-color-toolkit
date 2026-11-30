import { readStylesheet, type StylesheetFacts } from "../../adapters/stylesheet-ast.js";
import { isFunctionNode, parseSingleComponentValue } from "../../core/csstools-bridge.js";
import type { ColorMatch } from "../../core/types.js";

const STYLESHEET_LANGUAGES = new Set(["css", "scss", "sass", "less", "postcss", "tailwindcss"]);

export function writableMatchCheck(
	text: string,
	languageId: string
): (match: ColorMatch) => boolean {
	let facts: StylesheetFacts | undefined;
	return match => {
		const { start, end } = match.range;
		if (start < 0 || end > text.length || end <= start || text.slice(start, end) !== match.raw)
			return false;
		const node = parseSingleComponentValue(match.raw);
		if (!node || (isFunctionNode(node) && node.endToken[0] !== ")-token")) return false;
		if (!STYLESHEET_LANGUAGES.has(languageId) || text.trim() === match.raw) return true;
		facts ??= readStylesheet({ uri: "", languageId, getText: () => text });
		return (
			!facts.commentRanges?.some(comment => start < comment.end && comment.start < end) &&
			facts.declarations.some(
				({ valueRange }) =>
					valueRange !== undefined && valueRange.start <= start && end <= valueRange.end
			)
		);
	};
}
