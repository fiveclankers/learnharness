import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { before, it } from "node:test";
import { fileURLToPath } from "node:url";
import { compile } from "tailwindcss";

const require = createRequire(import.meta.url);
const stylesheet = fileURLToPath(new URL("../app/globals.css", import.meta.url));
let css: string;

before(async () => {
	// Compile the real stylesheet, including Tailwind's defaults/preflight.
	// JSX/SSR class assertions alone missed the @theme inline font bypass.
	const compiler = await compile(await fs.readFile(stylesheet, "utf8"), {
		base: path.dirname(stylesheet),
		loadStylesheet: async (id, base) => {
			const resolved = require.resolve(id === "tailwindcss" ? "tailwindcss/index.css" : id, { paths: [base] });
			return { path: resolved, base: path.dirname(resolved), content: await fs.readFile(resolved, "utf8") };
		},
	});
	css = compiler.build(["font-prose", "font-sans", "font-title", "font-ui", "font-mono"]);
});

function rules(selector: string): string[] {
	const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return [...css.matchAll(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]+)\\}`, "g"))].map(match => match[1]!);
}

it("reading utilities consume the live appearance variable, not a baked default stack", () => {
	for (const selector of [".font-prose", ".font-sans"]) {
		assert.equal(rules(selector).length, 1, selector);
		assert.match(rules(selector)[0]!, /font-family:\s*var\(--font-prose\);/);
	}
	assert.match(
		css,
		/--font-prose:\s*var\(--font-ui\);/,
		"reset/unset shares the interface's SF Pro and fallback stack",
	);
});

it("no compiled font-family declaration bypasses the reading setting via the loading-face variable", () => {
	assert.doesNotMatch(css, /(?:^|[;{])\s*font-family:[^;{}]*var\(--font-sans3\)/m);
});

it("UI chrome and titles share SF Pro, with SF Mono for code", () => {
	assert.match(rules(".font-ui")[0]!, /font-family:\s*var\(--font-ui\);/);
	assert.match(
		css,
		/--font-ui:\s*"SF Pro", var\(--font-sans3\), -apple-system, BlinkMacSystemFont, "Segoe UI", ui-sans-serif, system-ui, sans-serif;/,
	);
	assert.match(
		rules(".font-mono")[0]!,
		/font-family:\s*"SF Mono", var\(--font-jetbrains\), ui-monospace, SFMono-Regular, monospace;/,
	);
	assert.match(rules("body")[0]!, /font-family:\s*var\(--font-ui\);/);
	assert.match(rules(".font-title").join("\n"), /font-family:\s*var\(--font-title\);/);
	assert.match(
		css,
		/--font-title:\s*var\(--font-ui\);/,
	);
});

it("reading and input share a 16px Medium face, with compact input leading and 13px code", () => {
	assert.match(css, /--lh-prose-size:\s*16px;/);
	assert.match(css, /--lh-prose-leading:\s*1\.55;/);
	assert.match(css, /--lh-code-size:\s*13px;/);
	assert.match(css, /font-size:\s*var\(--lh-code-size\);/);
	assert.match(rules(".lh-prose")[0]!, /font-family:\s*var\(--font-prose\);/);
	assert.match(rules(".lh-prose")[0]!, /font-size:\s*var\(--lh-prose-size\);/);
	assert.match(rules(".lh-prose")[0]!, /font-weight:\s*var\(--font-weight-medium\);/);
	assert.match(rules(".lh-prose")[0]!, /line-height:\s*var\(--lh-prose-leading\);/);
	assert.match(rules(".lh-input")[0]!, /font-family:\s*var\(--font-prose\);/);
	assert.match(rules(".lh-input")[0]!, /font-size:\s*var\(--lh-prose-size\);/);
	assert.match(rules(".lh-input")[0]!, /font-weight:\s*var\(--font-weight-medium\);/);
	assert.match(rules(".lh-input")[0]!, /line-height:\s*1\.25;/);
	assert.match(rules(".font-title").join("\n"), /font-weight:\s*var\(--font-weight-semibold\);/);
	for (const selector of [".font-prose", ".font-sans"]) {
		assert.doesNotMatch(rules(selector).join("\n"), /font-size:|line-height:/);
	}
});
