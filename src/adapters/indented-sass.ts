/** 从缩进 Sass 语法树提取原始声明和作用域。所有范围均指向编辑器中的原文。 */
import { parser } from "@lezer/sass";

import {
	isTokenNode,
	isWhitespaceOrComment,
	parseComponentValues,
} from "../core/csstools-bridge.js";
import type {
	StyleAncestor,
	StyleDeclaration,
	StylesheetFacts,
	StyleScope,
} from "./stylesheet-ast.js";

const indentedParser = parser.configure({ dialect: "indented" });
type SassNode = ReturnType<typeof indentedParser.parse>["topNode"];

function isComment(node: SassNode): boolean {
	return node.name === "Comment" || node.name === "LineComment";
}

function assignmentFlags(text: string, start: number) {
	const flags = /[ \t]*!(default|global)\b/gy;
	flags.lastIndex = start;
	const matches: { name: string; start: number; end: number }[] = [];
	for (let match = flags.exec(text); match; match = flags.exec(text)) {
		matches.push({ name: match[1], start: match.index, end: flags.lastIndex });
	}
	return matches;
}

function firstFlag(declaration: SassNode): SassNode | null {
	return declaration.getChild("Default") ?? declaration.getChild("Global");
}

function parseIndented(text: string) {
	// 保留 BOM 占用的 UTF-16 位置。
	const source = text.startsWith("\ufeff") ? ` ${text.slice(1)}` : text;
	const tree = indentedParser.parse(source);
	const extraFlags: { start: number; end: number }[] = [];
	tree.iterate({
		enter(node) {
			if (node.name !== "Declaration") return;
			const flag = firstFlag(node.node);
			if (flag) extraFlags.push(...assignmentFlags(text, flag.from).slice(1));
		},
	});
	if (extraFlags.length === 0) return tree;

	// Lezer 一次只消费一个 Sass 赋值标志。用等长空格遮住其余标志, 避免后续声明脱离原块。
	const parts: string[] = [];
	let position = 0;
	for (const { start, end } of extraFlags) {
		parts.push(source.slice(position, start), " ".repeat(end - start));
		position = end;
	}
	parts.push(source.slice(position));
	return indentedParser.parse(parts.join(""));
}

function textWithoutComments(text: string, root: SassNode, range: StyleScope): string {
	const parts: string[] = [];
	let position = range.start;
	const walk = (node: SassNode): void => {
		if (node.from >= range.end || node.to <= range.start) return;
		if (isComment(node) && node.from >= range.start && node.to <= range.end) {
			parts.push(text.slice(position, node.from), " ");
			position = node.to;
			return;
		}
		for (let child = node.firstChild; child; child = child.nextSibling) walk(child);
	};
	walk(root);
	parts.push(text.slice(position, range.end));
	return parts.join("").trim();
}

function declarationOf(
	text: string,
	node: SassNode,
	ancestors: readonly StyleAncestor[],
	scope: StyleScope | undefined
): StyleDeclaration | undefined {
	const prop = node.firstChild;
	const colon = node.getChild(":");
	if (
		!prop ||
		!colon ||
		!["PropertyName", "VariableName", "SassVariableName"].includes(prop.name)
	)
		return undefined;
	const flag = firstFlag(node);
	const flags = flag ? assignmentFlags(text, flag.from) : [];
	let start: number | undefined;
	let end = colon.to;
	for (let child = colon.nextSibling; child; child = child.nextSibling) {
		if (child.name === "Block" || child.name === "Important" || child.from === flag?.from)
			break;
		if (isComment(child) || child.from === child.to) continue;
		if (child.type.isError) return undefined;
		start ??= child.from;
		end = child.to;
	}
	if (start === undefined) return undefined;
	const valueRange = { start, end };
	const expression = node.childBefore(end);
	if (expression?.name === "CallExpression" && !expression.getChild("ArgList")?.getChild(")"))
		return undefined;
	const value = textWithoutComments(text, node, valueRange);
	if (!value) return undefined;
	return {
		prop: text.slice(prop.from, prop.to),
		value,
		...(flags.some(item => item.name === "default") ? { defaultAssignment: true } : {}),
		ancestors,
		offset: node.from,
		valueRange,
		scope: flags.some(item => item.name === "global") ? undefined : scope,
	};
}

function collectImports(name: string, params: string, imports: string[]): void {
	if (name !== "import" && name !== "use" && name !== "forward") return;
	let first = true;
	for (const node of parseComponentValues(params)) {
		if (isWhitespaceOrComment(node)) continue;
		const token = isTokenNode(node) ? node.value : undefined;
		if (name === "import" && token?.[0] === "comma-token") {
			first = true;
			continue;
		}
		if (first && token?.[0] === "string-token" && !token[1].includes("#{") && token[4].value) {
			imports.push(token[4].value);
		}
		if (name !== "import") break;
		first = false;
	}
}

export function readIndentedSass(text: string): StylesheetFacts {
	const declarations: StyleDeclaration[] = [];
	const imports: string[] = [];
	const walk = (
		body: SassNode,
		ancestors: readonly StyleAncestor[],
		scope?: StyleScope
	): void => {
		for (let node = body.firstChild; node; node = node.nextSibling) {
			if (node.type.isError || isComment(node)) continue;
			const block = node.getChild("Block");
			if (node.name === "Declaration") {
				const fact = declarationOf(text, node, ancestors, scope);
				if (fact) declarations.push(fact);
			}

			const first = node.firstChild;
			const keyword =
				first && text[first.from] === "@" ? text.slice(first.from + 1, first.to) : "";
			const headerEnd = block?.from ?? node.to;
			const header = (start: number) =>
				textWithoutComments(text, node, { start, end: headerEnd });
			const params = keyword && first ? header(first.to) : "";
			collectImports(keyword, params, imports);
			if (!block) continue;
			const ancestor: StyleAncestor = keyword
				? { kind: "at-rule", name: keyword, params }
				: { kind: "rule", selector: header(node.from) };
			walk(block, [...ancestors, ancestor], { start: node.from, end: block.to });
		}
	};
	const tree = parseIndented(text);
	walk(tree.topNode, []);
	return { declarations, imports, commentRanges: commentRanges(tree), failed: false };
}

function commentRanges(tree: ReturnType<typeof parseIndented>): readonly StyleScope[] {
	const ranges: StyleScope[] = [];
	tree.iterate({
		enter(node) {
			if (isComment(node.node)) {
				ranges.push({ start: node.from, end: node.to });
				return false;
			}
		},
	});
	return ranges;
}

/** Sass 的注释可以延续到后续缩进行, 其结束位置由语法树决定。 */
export function indentedSassCommentRanges(text: string): readonly StyleScope[] {
	return commentRanges(parseIndented(text));
}
