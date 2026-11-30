/**
 * 对比度与前景色计算。
 *
 * 背景高亮模式需要一个可读的前景色。这里直接基于已解析的 `ResolvedColor` 计算,
 * 不重新解析颜色字符串 (旧 Color Highlight 的 `dynamic-contrast.js` 会二次正则解析)。
 */
import { buildResolved, contrastRatio, convertTo, relativeLuminance } from "./colorjs-bridge.js";
import type { ResolvedColor } from "./types.js";

const WHITE: ResolvedColor = buildResolved({ cssSpace: "srgb", channels: [1, 1, 1], alpha: 1 });
const BLACK: ResolvedColor = buildResolved({ cssSpace: "srgb", channels: [0, 0, 0], alpha: 1 });

export function white(): ResolvedColor {
	return WHITE;
}

export function black(): ResolvedColor {
	return BLACK;
}

/** WCAG 2.1 相对亮度。 */
export function luminance(color: ResolvedColor): number {
	return relativeLuminance(color);
}

/** WCAG 2.1 对比度。 */
export function contrast(a: ResolvedColor, b: ResolvedColor): number {
	return contrastRatio(a, b);
}

/**
 * 背景模式的前景色: 在黑白之间取对比度更高者。
 * 半透明颜色按与编辑器背景合成后的结果判断。
 */
export function foregroundFor(
	background: ResolvedColor,
	backdrop: ResolvedColor = WHITE
): ResolvedColor {
	const effective = compositeOn(background, backdrop);
	return contrast(effective, BLACK) >= contrast(effective, WHITE) ? BLACK : WHITE;
}

function compositeOn(color: ResolvedColor, backdrop: ResolvedColor): ResolvedColor {
	const alpha = Number.isNaN(color.alpha) ? 0 : color.alpha;
	if (alpha >= 1) return color;
	if (alpha <= 0) return backdrop;
	const source = convertTo(color, "srgb").coords;
	const dest = convertTo(backdrop, "srgb").coords;
	const channels = source.map((channel, index) => channel * alpha + dest[index] * (1 - alpha));
	return buildResolved({ cssSpace: "srgb", channels, alpha: 1 });
}

/** Hover 的 `contrast-on-white` / `contrast-on-black` 字段。 */
export function contrastAgainstExtremes(color: ResolvedColor): {
	readonly onWhite: number;
	readonly onBlack: number;
} {
	return {
		onWhite: contrast(compositeOn(color, WHITE), WHITE),
		onBlack: contrast(compositeOn(color, BLACK), BLACK),
	};
}
