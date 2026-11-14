/**
 * 发布前的一致性门禁。
 *
 * 本文件只做与插件内容无关的通用检查; 本插件专属的规则放在可选的 `scripts/check-extra.mjs`。
 *
 * 检查项:
 * 1. 图标产物与 `scripts/icon-spec.mjs` 一致;
 * 2. package.nls 中英 key 集一致, 且与清单占位符一一对应;
 * 3. l10n bundle 之间 key 集一致;
 * 4. src 内联的 l10n.t 字面量与中文 bundle 一一对应;
 * 5. contributes.configuration 默认值自洽 (checkConfigDefaults);
 * 6. `scripts/check-extra.mjs` 存在时执行它默认导出的 `checks(root)`。
 *
 * 用法: node scripts/check.mjs [--fix]
 *       `--fix` 先跑 fixConfigDefaults, 把配置默认值里只差复制的问题直接修好, 再照常跑全部检查。
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	checkConfigDefaults,
	checkInlineRuntimeStrings,
	checkL10nBundleParity,
	checkNlsParity,
	fixConfigDefaults,
} from "./lib/check-manifest.mjs";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");

// execFileSync 默认不设超时, 子进程卡住会让整条门禁链挂着而不是失败退出 —— 在 CI 上表现为
// job 一直跑到 runner 超时, 看不出是哪一步卡的。gen-icon 只做本地光栅化, 一分钟远远够用。
const GEN_ICON_TIMEOUT_MS = 60_000;

/**
 * 把子进程的 stdout/stderr 补进错误信息。
 *
 * execFileSync 已经把 stderr 拼进 error.message, 但只拼 stderr, 且超时被杀时可能什么都没有;
 * 所以这里补 stdout, 并对已经在 message 里的内容去重 —— 不去重就会把同一段报错打印两遍。
 */
const withOutput = error => {
	const detail = [error.stderr, error.stdout]
		.map(chunk => (chunk ? chunk.toString().trim() : ""))
		.filter(chunk => chunk && !error.message.includes(chunk))
		.join("\n");
	return detail ? `${error.message}\n${detail}` : error.message;
};

const problems = [];
const run = (label, fn) => {
	try {
		const found = fn();
		problems.push(...found);
		if (found.length === 0) console.log(`  ok  ${label}`);
		else console.log(`fail  ${label}`);
	} catch (error) {
		problems.push(`${label} 执行失败: ${error.message}`);
		console.log(`fail  ${label}`);
	}
};

if (process.argv.includes("--fix")) {
	const applied = fixConfigDefaults(ROOT);
	if (applied.length === 0) console.log("  ok  配置默认值没有可自动修复的问题");
	else {
		console.log(`fix  自动修复了 ${applied.length} 处可复制的默认值漂移:`);
		for (const message of applied) console.log(`  - ${message}`);
	}
}

console.log("checks:");

run("icon 产物与 spec 一致", () => {
	try {
		execFileSync(process.execPath, [join(ROOT, "scripts/gen-icon.mjs"), "--check"], {
			cwd: ROOT,
			stdio: "pipe",
			timeout: GEN_ICON_TIMEOUT_MS,
		});
	} catch (error) {
		// run() 只读 error.message, 所以子进程写到 stdout 的诊断信息必须在这里补进去。
		throw new Error(withOutput(error), { cause: error });
	}
	return [];
});
run("package.nls 与清单占位符一致", () => checkNlsParity(ROOT));
run("contributes 配置默认值自洽", () => checkConfigDefaults(ROOT));
run("l10n bundle key 集一致", () => checkL10nBundleParity(ROOT));
run("内联运行时文案与中文 bundle 一致", () => checkInlineRuntimeStrings(ROOT));

const extraPath = join(ROOT, "scripts/check-extra.mjs");
if (existsSync(extraPath)) {
	const { default: checks } = await import(extraPath);
	for (const [label, fn] of Object.entries(checks(ROOT))) run(label, fn);
}

if (problems.length > 0) {
	console.error("\ncheck failed:");
	for (const problem of problems) console.error(`  - ${problem}`);
	process.exit(1);
}
console.log("\nall checks passed");
