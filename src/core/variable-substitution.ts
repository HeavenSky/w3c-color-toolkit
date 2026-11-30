/** 按引用链代换 CSS 变量, 同时限制整次代换的字符数和引用数。 */
import {
	functionName,
	isFunctionNode,
	isTokenNode,
	isSimpleBlockNode,
	isWhitespaceOrComment,
	nodeSourceIndices,
	parseComponentValues,
	readIdent,
	type ComponentValue,
} from "./csstools-bridge.js";
import type { ResolveVariable, VariableCandidateValue } from "./types.js";

/** 默认代换深度, 与 advanced.variables.maxResolveDepth 的默认值一致。 */
export const DEFAULT_MAX_SUBSTITUTION_ROUNDS = 20;
const MAX_EXPANSION_CHARS = 32 * 1024;
const MAX_EXPANSION_REFERENCES = 256;

export interface SubstitutionResult {
	readonly text?: string;
	readonly names: readonly string[];
	readonly ambiguous?: readonly VariableCandidateValue[];
	readonly ambiguousName?: string;
}

interface VarArguments {
	readonly name: string;
	/** 没有逗号时为 undefined, 空回退是空字符串。 */
	readonly fallback?: string;
}

interface VarReference extends VarArguments {
	readonly start: number;
	readonly end: number;
}

export function varArguments(node: ComponentValue): VarArguments | undefined {
	if (!isFunctionNode(node) || node.endToken[0] !== ")-token") return undefined;
	const comma = node.value.findIndex(
		child => isTokenNode(child) && child.value[0] === "comma-token"
	);
	const head = (comma < 0 ? node.value : node.value.slice(0, comma)).filter(
		child => !isWhitespaceOrComment(child)
	);
	const name = readIdent(head);
	if (!name || name.length <= 2 || !name.startsWith("--")) return undefined;
	const fallback =
		comma < 0
			? undefined
			: node.value
					.slice(comma + 1)
					.map(child => child.toString())
					.join("")
					.trim();
	return { name, fallback };
}

function collectReferences(text: string): VarReference[] | undefined {
	const out: VarReference[] = [];
	const visit = (nodes: readonly ComponentValue[]): boolean => {
		for (const node of nodes) {
			if (isFunctionNode(node) && functionName(node) === "var") {
				const args = varArguments(node);
				const indices = nodeSourceIndices(node);
				if (!args || !indices) return false;
				out.push({ ...args, start: indices[0], end: indices[1] + 1 });
				continue;
			}
			if ((isFunctionNode(node) || isSimpleBlockNode(node)) && !visit(node.value))
				return false;
		}
		return true;
	};
	return visit(parseComponentValues(text)) ? out : undefined;
}

type Expansion =
	| { readonly kind: "resolved"; readonly text: string }
	| { readonly kind: "cycle"; readonly name: string }
	| {
			readonly kind: "ambiguous";
			readonly name: string;
			readonly candidates: readonly VariableCandidateValue[];
	  }
	| { readonly kind: "unresolved" | "budget" };

export function substituteVariables(
	text: string,
	resolve: ResolveVariable,
	atOffset: number,
	maxRounds: number = DEFAULT_MAX_SUBSTITUTION_ROUNDS
): SubstitutionResult {
	const names = new Set<string>();
	const active = new Set<string>();
	let charsLeft = MAX_EXPANSION_CHARS;
	let refsLeft = MAX_EXPANSION_REFERENCES;

	const expand = (input: string, depth: number): Expansion => {
		charsLeft -= input.length;
		if (charsLeft < 0 || depth > maxRounds) return { kind: "budget" };
		const references = collectReferences(input);
		if (!references) return { kind: "unresolved" };
		if (references.length === 0) return { kind: "resolved", text: input };
		refsLeft -= references.length;
		if (refsLeft < 0 || depth === maxRounds) return { kind: "budget" };

		const parts: string[] = [];
		let cursor = 0;
		for (const reference of references) {
			const { name, fallback } = reference;
			names.add(name);
			if (active.has(name)) return { kind: "cycle", name };
			const value = resolve(name, atOffset);
			if (value.kind === "ambiguous")
				return { kind: "ambiguous", name, candidates: value.candidates };
			let result: Expansion = { kind: "unresolved" };
			if (value.kind === "resolved") {
				active.add(name);
				result = expand(value.rawValue, depth + 1);
				active.delete(name);
				// 循环内的引用不使用 fallback, 回到循环外才允许回退。
				if (result.kind === "cycle" && result.name === name)
					result = { kind: "unresolved" };
			}
			if (result.kind === "unresolved" && fallback !== undefined)
				result = expand(fallback, depth + 1);
			if (result.kind !== "resolved") return result;
			parts.push(input.slice(cursor, reference.start), result.text);
			cursor = reference.end;
		}
		parts.push(input.slice(cursor));
		return { kind: "resolved", text: parts.join("") };
	};

	const result = expand(text, 0);
	if (result.kind === "resolved") return { text: result.text, names: [...names] };
	if (result.kind === "ambiguous")
		return { names: [...names], ambiguous: result.candidates, ambiguousName: result.name };
	return { names: [...names] };
}
