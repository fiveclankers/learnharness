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
	CODEX_PROVIDER,
	sessionCost,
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
				provider: CODEX_PROVIDER,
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

test("mixed Antigravity + Codex chat scopes quota, cache hit rate, token breakdown, and per-turn labels to active provider", async () => {
	let activeModel = { provider: CODEX_PROVIDER as string, id: "gpt-6.2-sol" };
	const antigravityQuotaCalls: string[] = [];
	const codexQuotaCalls: string[] = [];
	const futureReset5h = new Date(Date.now() + 2 * 3_600_000 + 15 * 60_000 + 20_000).toISOString();
	const futureResetWeekly = new Date(Date.now() + 3 * 86_400_000 + 4 * 3_600_000 + 20_000).toISOString();

	let codexPayload: CodexQuotaResponse = {
		available: true,
		source: "response-headers",
		accountLabel: "codex-user@example.com",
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
		accountId: "acct_1",
		accountLabel: "agy-user@example.com",
		windows: [
			{ id: "gemini_5h", kind: "session", label: "Gemini · 5h", usedPercent: 10, remainingPercent: 90, resetsAt: futureReset5h },
		],
		fetchedAt: "2026-12-01T12:00:00Z",
		stale: false,
		error: null,
	};

	const catalog = makeCatalog();
	globalThis.fetch = async (input) => {
		const url = String(input);
		if (url === "/api/models") return Response.json(catalog);
		if (url === "/api/settings") return Response.json({ settings: { models: {} } });
		if (url === "/api/chats/mixed-chat") {
			return Response.json({ settings: { model: activeModel } });
		}
		if (url.startsWith("/api/codex/quota")) {
			codexQuotaCalls.push(url);
			return Response.json(codexPayload);
		}
		if (url.startsWith("/api/antigravity/quota")) {
			antigravityQuotaCalls.push(url);
			return Response.json(agyPayload);
		}
		throw new Error(`unexpected request ${url}`);
	};

	const turns: TurnUsage[] = [
		{
			id: "t1",
			messageId: "m1",
			at: "2026-12-06T07:00:00Z",
			model: `${ANTIGRAVITY_PROVIDER}:gemini-4-neon`,
			acpUsageReported: true,
			steps: [{ inputTokens: 1_000, outputTokens: 500, cacheReadTokens: 9_000, cacheWriteTokens: 0, reasoningTokens: 100 }],
		},
		{
			id: "t2",
			messageId: "m2",
			at: "2026-12-06T07:05:00Z",
			model: `${CODEX_PROVIDER}:gpt-6.2-sol`,
			steps: [{ inputTokens: 2_000, outputTokens: 1_000, cacheReadTokens: 8_000, cacheWriteTokens: 0, reasoningTokens: 400 }],
		},
	];
	const pricing = sessionCost({ turns }, () => null);

	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);

	await act(async () => {
		root!.render(<StatsBar chatId="mixed-chat" turns={turns} contextTokens={11_000} pricing={pricing} />);
	});

	assert.equal(document.querySelector('[data-testid="stats-context"]')?.textContent, "11k / 272k");
	assert.deepEqual(codexQuotaCalls, [], "Codex quota must not fetch before opening");
	assert.deepEqual(antigravityQuotaCalls, [], "Antigravity quota must not fetch when Codex is active");

	// 1. Open popover with Codex active: fetches /api/codex/quota ONLY, shows Codex quota + Codex tokens
	await act(async () => {
		document.querySelector<HTMLButtonElement>('[data-testid="stats-summary"]')!.click();
	});

	assert.deepEqual(codexQuotaCalls, ["/api/codex/quota"]);
	assert.deepEqual(antigravityQuotaCalls, []);

	const detail = document.querySelector('[data-testid="stats-detail"]')!;
	assert.equal(detail.querySelector('[data-testid="antigravity-quota-section"]'), null);
	assert.equal(detail.querySelector('[data-testid="antigravity-token-breakdown"]'), null);
	assert.ok(!detail.textContent?.includes("Antigravity tokens"));

	const codexQuota = detail.querySelector('[data-testid="codex-quota-section"]')!;
	assert.equal(codexQuota.querySelector('[data-testid="codex-quota-subtitle"]')?.textContent, "OpenAI Codex · Plus");
	assert.equal(codexQuota.querySelector('[data-testid="codex-quota-account"]')?.textContent, "codex-user@example.com");
	assert.equal(codexQuota.querySelector('[data-testid="codex-quota-source"]')?.textContent, "from last turn");

	const w1 = codexQuota.querySelector('[data-testid="codex-quota-window-primary"]')!;
	assert.match(w1.textContent ?? "", /5h limit/);
	assert.match(w1.textContent ?? "", /80% left/);
	assert.match(w1.textContent ?? "", /resets in 2h 1[45]m/);
	const bar1 = w1.querySelector('[role="progressbar"]')!;
	assert.equal(bar1.getAttribute("aria-valuenow"), "80");

	const w2 = codexQuota.querySelector('[data-testid="codex-quota-window-secondary"]')!;
	assert.match(w2.textContent ?? "", /Weekly limit/);
	assert.match(w2.textContent ?? "", /65% left/);
	assert.match(w2.textContent ?? "", /resets in 3d 4h/);

	// Codex cache hit rate = 8000 / (2000 + 8000) = 80.0%, labeled "Codex cache hit rate" in mixed chat
	assert.equal(detail.querySelector('[data-testid="stats-cache-hit-rate"]')?.textContent, "Codex cache hit rate80.0%");

	const codexTokens = detail.querySelector('[data-testid="codex-tokens-section"]')!;
	assert.match(codexTokens.textContent ?? "", /Input\s*2k/);
	assert.match(codexTokens.textContent ?? "", /Cached\s*8k/);
	assert.match(codexTokens.textContent ?? "", /Output\s*1k \(incl\. 400 reasoning\)/);
	assert.match(codexTokens.textContent ?? "", /Total\s*11k/);

	// Per-turn row shows token total for Codex turn (11k tok) instead of repeating "OpenAI Codex"
	const turnRows = [...detail.querySelectorAll("ul:not([data-testid$='-quota-windows']) > li")];
	assert.equal(turnRows.length, 2);
	assert.match(turnRows[0]!.textContent ?? "", /10\.5k tok/);
	assert.match(turnRows[1]!.textContent ?? "", /11k tok/);
	assert.ok(!turnRows[1]!.textContent?.includes("OpenAI Codex"));

	// Refresh triggers ?refresh=1 and surfaces stale badge
	codexPayload = { ...codexPayload, source: "wham-usage", stale: true };
	await act(async () => {
		detail.querySelector<HTMLButtonElement>('[data-testid="codex-quota-refresh"]')!.click();
	});
	assert.deepEqual(codexQuotaCalls, ["/api/codex/quota", "/api/codex/quota?refresh=1"]);
	assert.equal(detail.querySelector('[data-testid="codex-quota-stale"]')?.textContent, "Stale");
	assert.equal(detail.querySelector('[data-testid="codex-quota-source"]'), null);

	// 2. Switch back to Antigravity: switches cleanly to /api/antigravity/quota and Antigravity sections
	activeModel = { provider: ANTIGRAVITY_PROVIDER, id: "gemini-4-neon" };
	await act(async () => notifySettingsSaved("models"));

	assert.deepEqual(antigravityQuotaCalls, ["/api/antigravity/quota"]);
	assert.ok(document.querySelector('[data-testid="antigravity-quota-section"]'));
	assert.ok(document.querySelector('[data-testid="antigravity-token-breakdown"]'));
	assert.equal(document.querySelector('[data-testid="codex-quota-section"]'), null);
	assert.equal(document.querySelector('[data-testid="codex-tokens-section"]'), null);
	assert.equal(document.querySelector('[data-testid="stats-cache-hit-rate"]')?.textContent, "Antigravity cache hit rate90.0%");

	// 3. Switch to Claude Code: neither Antigravity nor Codex quota/token sections render
	activeModel = { provider: CLAUDE_CODE_PROVIDER, id: "opus" };
	await act(async () => notifySettingsSaved("models"));

	assert.equal(document.querySelector('[data-testid="antigravity-quota-section"]'), null);
	assert.equal(document.querySelector('[data-testid="codex-quota-section"]'), null);
	assert.equal(document.querySelector('[data-testid="antigravity-token-breakdown"]'), null);
	assert.equal(document.querySelector('[data-testid="codex-tokens-section"]'), null);
	assert.deepEqual(antigravityQuotaCalls, ["/api/antigravity/quota"]);
	assert.deepEqual(codexQuotaCalls, ["/api/codex/quota", "/api/codex/quota?refresh=1"]);

	// 4. Switch to BYOK OpenAI: neither Antigravity nor Codex quota/token sections render
	activeModel = { provider: "openai", id: "gpt-5.2" };
	await act(async () => notifySettingsSaved("models"));

	assert.equal(document.querySelector('[data-testid="antigravity-quota-section"]'), null);
	assert.equal(document.querySelector('[data-testid="codex-quota-section"]'), null);
	assert.equal(document.querySelector('[data-testid="antigravity-token-breakdown"]'), null);
	assert.equal(document.querySelector('[data-testid="codex-tokens-section"]'), null);
});

test("in-flight Antigravity quota response cannot overwrite Codex state after provider switch", async () => {
	let activeModel = { provider: ANTIGRAVITY_PROVIDER as string, id: "gemini-4-neon" };
	let resolveAgy!: (res: Response) => void;
	const agyPending = new Promise<Response>((resolve) => {
		resolveAgy = resolve;
	});

	const catalog = makeCatalog();
	globalThis.fetch = async (input) => {
		const url = String(input);
		if (url === "/api/models") return Response.json(catalog);
		if (url === "/api/settings") return Response.json({ settings: { models: {} } });
		if (url === "/api/chats/race-chat") return Response.json({ settings: { model: activeModel } });
		if (url === "/api/antigravity/quota") return agyPending;
		if (url === "/api/codex/quota") {
			return Response.json({
				available: true,
				source: "wham-usage",
				accountLabel: "codex-race@example.com",
				planType: "Pro",
				windows: [
					{ id: "primary", label: "5h limit", remainingFraction: 0.95, usedPercent: 5, resetAt: null, windowMinutes: 300 },
				],
				fetchedAt: Date.now(),
				stale: false,
				error: null,
			} satisfies CodexQuotaResponse);
		}
		throw new Error(`unexpected request ${url}`);
	};

	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);

	await act(async () => {
		root!.render(<StatsBar chatId="race-chat" turns={[]} />);
	});

	// Open popover while Antigravity is active (Antigravity request stays pending)
	await act(async () => {
		document.querySelector<HTMLButtonElement>('[data-testid="stats-summary"]')!.click();
	});
	assert.ok(document.querySelector('[data-testid="antigravity-quota-loading"]'));

	// Switch to Codex while Antigravity is still in-flight
	activeModel = { provider: CODEX_PROVIDER, id: "gpt-6.2-sol" };
	await act(async () => notifySettingsSaved("models"));

	assert.ok(document.querySelector('[data-testid="codex-quota-section"]'));
	assert.equal(document.querySelector('[data-testid="codex-quota-subtitle"]')?.textContent, "OpenAI Codex · Pro");

	// Now resolve the stale Antigravity request with an error payload
	await act(async () => {
		resolveAgy(Response.json({ error: "stale antigravity failure" }, { status: 500 }));
	});

	// Codex quota state must remain intact and uncorrupted
	assert.equal(document.querySelector('[data-testid="antigravity-quota-section"]'), null);
	assert.equal(document.querySelector('[data-testid="codex-quota-unavailable"]'), null);
	assert.match(document.querySelector('[data-testid="codex-quota-window-primary"]')?.textContent ?? "", /95% left/);
});

test("draft/empty chat with Codex selected allows opening popover to check limits and handles unavailable quota", async () => {
	const codexCalls: string[] = [];
	const catalog = makeCatalog();
	globalThis.fetch = async (input) => {
		const url = String(input);
		if (url === "/api/models") return Response.json(catalog);
		if (url === "/api/settings") {
			return Response.json({
				settings: {
					models: {
						strong: { model: { provider: CODEX_PROVIDER, id: "gpt-6.2-sol" }, thinkingLevel: "medium" },
					},
				},
			});
		}
		if (url === "/api/codex/quota") {
			codexCalls.push(url);
			return Response.json({
				available: false,
				source: "none",
				accountLabel: null,
				planType: null,
				windows: [],
				fetchedAt: Date.now(),
				stale: false,
				error: "Run a Codex turn or retry Refresh to load usage limits.",
			} satisfies CodexQuotaResponse);
		}
		throw new Error(`unexpected request ${url}`);
	};

	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);

	await act(async () => {
		root!.render(<StatsBar turns={[]} />);
	});

	const summary = document.querySelector<HTMLButtonElement>('[data-testid="stats-summary"]');
	assert.ok(summary, "draft chat with Codex selected must allow opening stats popover");
	assert.equal(document.querySelector('[data-testid="stats-context"]')?.textContent, "? / 272k");
	assert.deepEqual(codexCalls, []);

	await act(async () => {
		summary!.click();
	});

	assert.deepEqual(codexCalls, ["/api/codex/quota"]);
	assert.equal(document.querySelector('[data-testid="codex-tokens-section"]'), null);
	const unavailable = document.querySelector('[data-testid="codex-quota-unavailable"]')!;
	assert.match(unavailable.textContent ?? "", /Limits unavailable/);
	assert.match(unavailable.textContent ?? "", /Run a Codex turn or retry Refresh to load usage limits\./);
});
