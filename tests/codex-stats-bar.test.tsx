import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { StatsBar as StatsBarBase } from "../components/stats-bar.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { notifySettingsSaved } from "../components/settings-signal.ts";
import {
	ANTIGRAVITY_PROVIDER,
	CLAUDE_CODE_PROVIDER,
	type CodexQuotaResponse,
	type ModelCatalogResponse,
	type TurnUsage,
} from "../src/core/index.ts";
import type { AntigravityQuotaResponse } from "../src/core/contracts/antigravity.ts";

function StatsBar(props: React.ComponentProps<typeof StatsBarBase>) {
	return (
		<InteractionLayersProvider>
			<StatsBarBase {...props} />
		</InteractionLayersProvider>
	);
}

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement,
	CustomEvent: dom.window.CustomEvent,
	IS_REACT_ACT_ENVIRONMENT: true,
});

const originalFetch = globalThis.fetch;
let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
	root = undefined;
	host = undefined;
	globalThis.fetch = originalFetch;
});

function makeCatalog(): ModelCatalogResponse {
	return {
		models: [
			{
				id: "gemini-4-neon",
				name: "Gemini 4 Neon",
				provider: ANTIGRAVITY_PROVIDER,
				reasoning: true,
				input: ["text"],
				supportedLevels: ["low", "medium", "high"],
				cost: null,
				contextWindow: 1_000_000,
				maxTokens: 65_536,
			},
			{
				id: "gpt-6.2-sol",
				name: "GPT-6.2 Sol",
				provider: "chatgpt",
				reasoning: true,
				input: ["text"],
				supportedLevels: ["low", "medium", "high"],
				cost: null,
				contextWindow: 272_000,
				maxTokens: 128_000,
			},
			{
				id: "opus",
				name: "Claude Opus",
				provider: CLAUDE_CODE_PROVIDER,
				reasoning: true,
				input: ["text"],
				supportedLevels: ["low", "medium", "high"],
				cost: null,
				contextWindow: 200_000,
				maxTokens: 32_000,
			},
			{
				id: "gpt-5.2",
				name: "GPT-5.2",
				provider: "openai",
				reasoning: true,
				input: ["text"],
				supportedLevels: ["low", "medium", "high"],
				cost: { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 },
				contextWindow: 400_000,
				maxTokens: 128_000,
			},
		],
		providers: [],
		defaults: null,
		slots: { strong: null, cheap: null, vision: null },
		rolePins: {} as ModelCatalogResponse["rolePins"],
	};
}

test("mixed Antigravity + ChatGPT chat scopes quota popover to the active provider", async () => {
	let activeModel = { provider: "chatgpt", id: "gpt-6.2-sol" };
	const antigravityQuotaCalls: string[] = [];
	const codexQuotaCalls: string[] = [];
	const futureReset5h = new Date(Date.now() + 2 * 3_600_000 + 15 * 60_000 + 20_000).toISOString();
	const futureResetWeekly = new Date(Date.now() + 3 * 86_400_000 + 4 * 3_600_000 + 20_000).toISOString();

	const codexPayload: CodexQuotaResponse = {
		available: true,
		source: "response-headers",
		accountLabel: "chatgpt-user@example.com",
		planType: "Plus",
		windows: [
			{ id: "primary", label: "5h limit", remainingFraction: 0.8, usedPercent: 20, resetAt: futureReset5h, windowMinutes: 300 },
			{ id: "secondary", label: "Weekly limit", remainingFraction: 0.65, usedPercent: 35, resetAt: futureResetWeekly, windowMinutes: 10080 },
		],
		fetchedAt: Date.now(),
		stale: false,
		error: null,
	};

	const agyPayload: AntigravityQuotaResponse = {
		available: true,
		source: "bridge",
		accountId: "acct_primary",
		accountLabel: "agy@example.com",
		windows: [
			{ id: "gemini_5h", kind: "session", label: "Gemini · 5h", usedPercent: 25, remainingPercent: 75, resetsAt: futureReset5h },
		],
		fetchedAt: new Date().toISOString(),
		stale: false,
		error: null,
	};

	globalThis.fetch = async (input) => {
		const url = String(input);
		if (url === "/api/models") return Response.json(makeCatalog());
		if (url === "/api/settings") return Response.json({ settings: { models: {} } });
		if (url === "/api/chats/mix-chat") return Response.json({ settings: { model: activeModel } });
		if (url.startsWith("/api/codex/quota")) {
			codexQuotaCalls.push(url);
			return Response.json(codexPayload);
		}
		if (url.startsWith("/api/antigravity/quota")) {
			antigravityQuotaCalls.push(url);
			return Response.json(agyPayload);
		}
		throw new Error(`Unexpected fetch: ${url}`);
	};

	const turns: TurnUsage[] = [
		{ id: "t1", messageId: "m1", model: "chatgpt:gpt-6.2-sol", steps: [], at: new Date().toISOString() },
	];

	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	await act(async () => {
		root!.render(<StatsBar chatId="mix-chat" turns={turns} contextTokens={100_000} />);
	});

	await act(async () => {
		host!.querySelector<HTMLButtonElement>('[data-testid="stats-summary"]')!.click();
	});

	assert.deepEqual(codexQuotaCalls, ["/api/codex/quota"]);
	assert.equal(antigravityQuotaCalls.length, 0);
	assert.equal(document.querySelector('[data-testid="codex-quota-source"]')?.textContent, "from last turn");
	assert.match(document.querySelector('[data-testid="codex-quota-subtitle"]')?.textContent ?? "", /ChatGPT · Plus/);
	assert.match(document.querySelector('[data-testid="codex-quota-window-primary"]')?.textContent ?? "", /80% left/);
	assert.equal(document.querySelector('[data-testid="antigravity-quota-section"]'), null);

	activeModel = { provider: ANTIGRAVITY_PROVIDER, id: "gemini-4-neon" };
	await act(async () => notifySettingsSaved("models"));
	assert.deepEqual(antigravityQuotaCalls, ["/api/antigravity/quota"]);
	assert.equal(document.querySelector('[data-testid="codex-quota-section"]'), null);
	assert.equal(document.querySelector('[data-testid="antigravity-quota-account"]')?.textContent, "agy@example.com");

	activeModel = { provider: "openai", id: "gpt-5.2" };
	await act(async () => notifySettingsSaved("models"));
	assert.equal(document.querySelector('[data-testid="antigravity-quota-section"]'), null);
	assert.equal(document.querySelector('[data-testid="codex-quota-section"]'), null);

	activeModel = { provider: CLAUDE_CODE_PROVIDER, id: "opus" };
	await act(async () => notifySettingsSaved("models"));
	assert.equal(document.querySelector('[data-testid="antigravity-quota-section"]'), null);
	assert.equal(document.querySelector('[data-testid="codex-quota-section"]'), null);
});
