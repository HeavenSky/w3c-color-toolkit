import { readStylesheet } from "../../adapters/stylesheet-ast.js";
import { isFunctionNode, parseSingleComponentValue } from "../../core/csstools-bridge.js";
import type { ColorMatch, ColorRange } from "../../core/types.js";

const STYLESHEET_LANGUAGES = new Set(["css", "scss", "less", "postcss", "tailwindcss"]);

export function writableMatchCheck(
	text: string,
	languageId: string
): (match: ColorMatch) => boolean {
	let values: readonly ColorRange[] | undefined;
	return match => {
		const { start, end } = match.range;
		if (start < 0 || end > text.length || end <= start || text.slice(start, end) !== match.raw)
			return false;
		const node = parseSingleComponentValue(match.raw);
		if (!node || (isFunctionNode(node) && node.endToken[0] !== ")-token")) return false;
		if (!STYLESHEET_LANGUAGES.has(languageId) || text.trim() === match.raw) return true;
		values ??= readStylesheet({
			uri: "",
			languageId,
			getText: () => text,
		}).declarations.flatMap(declaration =>
			declaration.valueRange ? [declaration.valueRange] : []
		);
		return values.some(value => value.start <= start && end <= value.end);
	};
}
