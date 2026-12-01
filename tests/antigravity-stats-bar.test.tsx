import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { StatsBar as StatsBarBase, contextLimitForModel } from "../components/stats-bar.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { formatCurrencyAmount, formatResetCountdown } from "../components/usage-format.ts";
import { ANTIGRAVITY_PROVIDER, type ModelCatalogResponse, type TurnUsage } from "../src/core/index.ts";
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

test("formatCurrencyAmount and formatResetCountdown format currency and future/invalid/past timestamps cleanly", () => {
	assert.equal(formatCurrencyAmount(0.0412, "USD"), "$0.0412");
	assert.equal(formatCurrencyAmount(1.5, "usd"), "$1.50");
	assert.equal(formatCurrencyAmount(0.03, "eur"), "0.0300 EUR");

	const now = Date.parse("2026-12-01T12:00:00Z");
	assert.equal(formatResetCountdown(undefined, now), null);
	assert.equal(formatResetCountdown("not-a-date", now), null);
	assert.equal(formatResetCountdown("2026-12-01T11:59:00Z", now), null);
	assert.equal(formatResetCountdown("2026-12-01T12:00:00Z", now), null);
	assert.equal(formatResetCountdown("2026-12-01T12:00:30Z", now), "in <1m");
	assert.equal(formatResetCountdown("2026-12-01T14:14:00Z", now), "in 2h 14m");
	assert.equal(formatResetCountdown("2026-12-05T15:00:00Z", now), "in 4d 3h");
});

test("contextLimitForModel prefers live cliWindow for Antigravity and falls back to catalog limit", () => {
	const limits = new Map<string, number>([
		[`${ANTIGRAVITY_PROVIDER}:gemini-2.5-pro`, 1_048_576],
		["claude-code:opus", 200_000],
	]);
	assert.equal(
		contextLimitForModel(`${ANTIGRAVITY_PROVIDER}:gemini-2.5-pro`, limits, { model: `${ANTIGRAVITY_PROVIDER}:gemini-2.5-pro`, tokens: 500_000 }),
		500_000,
	);
	assert.equal(
		contextLimitForModel(`${ANTIGRAVITY_PROVIDER}:gemini-2.5-pro`, limits, { model: `${ANTIGRAVITY_PROVIDER}:claude-sonnet`, tokens: 200_000 }),
		1_048_576,
	);
	assert.equal(contextLimitForModel(`${ANTIGRAVITY_PROVIDER}:gemini-2.5-pro`, limits, null), 1_048_576);
	// Claude Code still strictly requires matching cliWindow (never catalog fallback).
	assert.equal(contextLimitForModel("claude-code:opus", limits, null), null);
});

test("Antigravity StatsBar shows compact Antigravity/reported-cost summary, lazy quota fetch on open, refresh, and token breakdown", async () => {
	const quotaCalls: string[] = [];
	const futureReset = new Date(Date.now() + 2 * 3_600_000 + 15 * 60_000 + 20_000).toISOString();
	let quotaPayload: AntigravityQuotaResponse = {
		available: true,
		source: "bridge",
		accountId: "acct_primary",
		accountLabel: "primary@example.com",
		windows: [
			{ id: "gemini_5h", kind: "session", label: "Gemini · 5h", usedPercent: 25, remainingPercent: 75, resetsAt: futureReset },
			{ id: "claude_weekly", kind: "weekly", label: "Claude & GPT · Weekly", usedPercent: 10, remainingPercent: 90 },
		],
		fetchedAt: "2026-12-01T12:00:00Z",
		stale: false,
		error: null,
	};
	const catalog: ModelCatalogResponse = {
		models: [
			{
				id: "gemini-2.5-pro",
				name: "Gemini 2.5 Pro",
				provider: ANTIGRAVITY_PROVIDER,
				reasoning: true,
				input: ["text"],
				supportedLevels: ["low", "medium", "high"],
				cost: null,
				contextWindow: 1_000_000,
				maxTokens: 65_536,
			},
		],
		providers: [],
		defaults: null,
		slots: { strong: null, cheap: null, vision: null },
		rolePins: {} as ModelCatalogResponse["rolePins"],
	};
	globalThis.fetch = async (input) => {
		const url = String(input);
		if (url === "/api/models") return Response.json(catalog);
		if (url === "/api/settings") return Response.json({ settings: { models: {} } });
		if (url === "/api/chats/agy-chat") {
			return Response.json({ settings: { model: { provider: ANTIGRAVITY_PROVIDER, id: "gemini-2.5-pro" } } });
		}
		if (url === "/api/antigravity/quota" || url === "/api/antigravity/quota?refresh=1") {
			quotaCalls.push(url);
			return Response.json(quotaPayload);
		}
		throw new Error(`unexpected request ${url}`);
	};

	const turns: TurnUsage[] = [
		{
			id: "t1",
			messageId: "m1",
			at: "2026-12-01T11:00:00Z",
			model: `${ANTIGRAVITY_PROVIDER}:gemini-2.5-pro`,
			acpUsageReported: true,
			steps: [{ inputTokens: 1_200, outputTokens: 800, cacheReadTokens: 7_600, cacheWriteTokens: 0, reasoningTokens: 300 }],
		},
		{
			id: "t2",
			messageId: "m2",
			at: "2026-12-01T11:05:00Z",
			model: `${ANTIGRAVITY_PROVIDER}:gemini-2.5-pro`,
			steps: [{ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }],
		},
	];

	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);

	await act(async () => {
		root!.render(<StatsBar chatId="agy-chat" turns={turns} contextTokens={12_000} />);
	});

	assert.equal(document.querySelector('[data-testid="stats-context"]')?.textContent, "12k / 1M");
	assert.equal(document.querySelector('[data-testid="stats-cost"]')?.textContent, "Antigravity");
	assert.deepEqual(quotaCalls, [], "quota must NOT be fetched before popover opens");

	// Open popover -> lazy fetch GET /api/antigravity/quota
	const summary = document.querySelector<HTMLButtonElement>('[data-testid="stats-summary"]')!;
	await act(async () => {
		summary.click();
	});
	assert.deepEqual(quotaCalls, ["/api/antigravity/quota"]);

	const detail = document.querySelector('[data-testid="stats-detail"]')!;
	const breakdown = detail.querySelector('[data-testid="antigravity-token-breakdown"]')!;
	assert.match(breakdown.textContent ?? "", /Input\s*1\.2k/);
	assert.match(breakdown.textContent ?? "", /Cached\s*7\.6k/);
	assert.match(breakdown.textContent ?? "", /Output\s*800 \(incl\. 300 reasoning\)/);
	assert.match(breakdown.textContent ?? "", /Total\s*9\.6k/);
	assert.equal(detail.querySelector('[data-testid="antigravity-usage-coverage"]')?.textContent, "Reported across 1 of 2 Antigravity turns");

	// Quota windows + countdown only when resetsAt is present
	const w1 = detail.querySelector('[data-testid="antigravity-quota-window-gemini_5h"]')!;
	assert.match(w1.textContent ?? "", /Gemini · 5h/);
	assert.match(w1.textContent ?? "", /75% left/);
	assert.match(w1.textContent ?? "", /resets in 2h 1[45]m/);
	const w2 = detail.querySelector('[data-testid="antigravity-quota-window-claude_weekly"]')!;
	assert.match(w2.textContent ?? "", /Claude & GPT · Weekly/);
	assert.match(w2.textContent ?? "", /90% left/);
	assert.ok(!w2.textContent?.includes("resets"), "missing resetsAt omits reset countdown");

	// Per-turn breakdown shows 9.6k tok for measured turn and — for legacy unmeasured turn
	const turnRows = [...detail.querySelectorAll("ul:not([data-testid='antigravity-quota-windows']) > li")];
	assert.equal(turnRows.length, 2);
	assert.match(turnRows[0]!.textContent ?? "", /9\.6k tok/);
	assert.match(turnRows[1]!.textContent ?? "", /0 steps\s*—|1 steps\s*—/);
	assert.ok(!turnRows[1]!.textContent?.includes("Usage unavailable"));

	// Refresh button calls ?refresh=1 and surfaces stale badge
	quotaPayload = { ...quotaPayload, stale: true };
	const refreshBtn = detail.querySelector<HTMLButtonElement>('[data-testid="antigravity-quota-refresh"]')!;
	await act(async () => {
		refreshBtn.click();
	});
	assert.deepEqual(quotaCalls, ["/api/antigravity/quota", "/api/antigravity/quota?refresh=1"]);
	assert.equal(detail.querySelector('[data-testid="antigravity-quota-stale"]')?.textContent, "Stale");

	// When turns report ACP cost, summary bar and turn row display formatted cost
	await act(async () => {
		root!.render(
			<StatsBar
				chatId="agy-chat"
				turns={[{ ...turns[0]!, reportedCost: { amount: 0.0412, currency: "USD" } }]}
				contextTokens={0}
			/>,
		);
	});
	assert.equal(document.querySelector('[data-testid="stats-context"]')?.textContent, "0 / 1M");
	assert.equal(document.querySelector('[data-testid="stats-cost"]')?.textContent, "$0.0412");
	assert.match(document.querySelector('[data-testid="stats-detail"] ul:not([data-testid="antigravity-quota-windows"]) > li')?.textContent ?? "", /\$0\.0412/);
});

test("Antigravity StatsBar handles legacy all-zero turns and unavailable quota errors cleanly", async () => {
	const catalog: ModelCatalogResponse = {
		models: [],
		providers: [],
		defaults: null,
		slots: { strong: null, cheap: null, vision: null },
		rolePins: {} as ModelCatalogResponse["rolePins"],
	};
	globalThis.fetch = async (input) => {
		const url = String(input);
		if (url === "/api/models") return Response.json(catalog);
		if (url === "/api/settings") return Response.json({ settings: { models: {} } });
		if (url === "/api/chats/agy-legacy") return Response.json({ settings: {} });
		if (url === "/api/antigravity/quota") {
			return Response.json({
				available: false,
				source: "none",
				accountId: "",
				accountLabel: "",
				windows: [],
				fetchedAt: null,
				stale: false,
				error: "Antigravity bridge not connected",
			} satisfies AntigravityQuotaResponse);
		}
		throw new Error(`unexpected request ${url}`);
	};

	const legacyTurn: TurnUsage = {
		id: "legacy1",
		messageId: "m1",
		at: "2026-11-20T00:00:00Z",
		model: `${ANTIGRAVITY_PROVIDER}:gemini-2.5-pro`,
		steps: [{ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: undefined }],
	};

	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => {
		root!.render(<StatsBar chatId="agy-legacy" turns={[legacyTurn]} contextTokens={null} />);
	});
	await act(async () => {
		document.querySelector<HTMLButtonElement>('[data-testid="stats-summary"]')!.click();
	});

	assert.equal(document.querySelector('[data-testid="antigravity-usage-unavailable"]')?.textContent, "Usage unavailable");
	const legacyTurnRow = document.querySelector('[data-testid="stats-detail"] ul:not([data-testid="antigravity-quota-windows"]) > li');
	assert.match(legacyTurnRow?.textContent ?? "", /1 steps\s*—/);
	assert.ok(!legacyTurnRow?.textContent?.includes("Usage unavailable"));
	const quotaUnavailable = document.querySelector('[data-testid="antigravity-quota-unavailable"]')!;
	assert.match(quotaUnavailable.textContent ?? "", /Limits unavailable/);
	assert.match(quotaUnavailable.textContent ?? "", /Antigravity bridge not connected/);
});

test("Antigravity StatsBar shows ctx occupancy for parked turns, pending note before first settle, and no false coverage warning once settled", async () => {
	const catalog: ModelCatalogResponse = {
		models: [],
		providers: [],
		defaults: null,
		slots: { strong: null, cheap: null, vision: null },
		rolePins: {} as ModelCatalogResponse["rolePins"],
	};
	globalThis.fetch = async (input) => {
		const url = String(input);
		if (url === "/api/models") return Response.json(catalog);
		if (url === "/api/settings") return Response.json({ settings: { models: {} } });
		if (url === "/api/chats/agy-parked") return Response.json({ settings: {} });
		if (url === "/api/antigravity/quota") {
			return Response.json({
				available: false,
				source: "none",
				accountId: "",
				accountLabel: "",
				windows: [],
				fetchedAt: null,
				stale: false,
				error: null,
			} satisfies AntigravityQuotaResponse);
		}
		throw new Error(`unexpected request ${url}`);
	};

	const parkedTurn: TurnUsage = {
		id: "p1",
		messageId: "m1",
		at: "2026-12-01T12:00:00Z",
		model: `${ANTIGRAVITY_PROVIDER}:gemini-2.5-pro`,
		steps: [],
		acpContext: { used: 27_170, size: 1_048_576 },
	};

	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);

	// 1. Parked-only session: shows "Tokens finalize when prompt settles" and "27.2k ctx" (never "Usage unavailable").
	await act(async () => {
		root!.render(<StatsBar chatId="agy-parked" turns={[parkedTurn]} contextTokens={27_170} />);
	});
	await act(async () => {
		document.querySelector<HTMLButtonElement>('[data-testid="stats-summary"]')!.click();
	});

	assert.equal(document.querySelector('[data-testid="antigravity-usage-pending"]')?.textContent, "Tokens finalize when prompt settles");
	assert.equal(document.querySelector('[data-testid="antigravity-usage-unavailable"]'), null);
	const parkedOnlyRows = [...document.querySelectorAll('[data-testid="stats-detail"] ul:not([data-testid="antigravity-quota-windows"]) > li')];
	assert.equal(parkedOnlyRows.length, 1);
	assert.match(parkedOnlyRows[0]!.textContent ?? "", /27\.2k ctx/);
	assert.ok(!parkedOnlyRows[0]!.textContent?.includes("Usage unavailable"));

	// 2. Mixed parked + settled ACP turns: shows clean token breakdown, 27.2k ctx on parked turn, 9.6k tok on settled turn, and NO false coverage warning.
	const settledTurn: TurnUsage = {
		id: "s1",
		messageId: "m2",
		at: "2026-12-01T12:02:00Z",
		model: `${ANTIGRAVITY_PROVIDER}:gemini-2.5-pro`,
		acpUsageReported: true,
		acpContext: { used: 37_905, size: 1_048_576 },
		steps: [{ inputTokens: 1_200, outputTokens: 800, cacheReadTokens: 7_600, cacheWriteTokens: 0, reasoningTokens: 300 }],
	};
	await act(async () => {
		root!.render(<StatsBar chatId="agy-parked" turns={[parkedTurn, settledTurn]} contextTokens={37_905} />);
	});

	const breakdown = document.querySelector('[data-testid="antigravity-token-breakdown"]')!;
	assert.match(breakdown.textContent ?? "", /Input\s*1\.2k/);
	assert.match(breakdown.textContent ?? "", /Cached\s*7\.6k/);
	assert.match(breakdown.textContent ?? "", /Output\s*800 \(incl\. 300 reasoning\)/);
	assert.match(breakdown.textContent ?? "", /Total\s*9\.6k/);
	assert.equal(document.querySelector('[data-testid="antigravity-usage-coverage"]'), null);
	assert.equal(document.querySelector('[data-testid="antigravity-usage-pending"]'), null);
	assert.equal(document.querySelector('[data-testid="antigravity-usage-unavailable"]'), null);
	assert.equal(document.querySelector('[data-testid="stats-cache-hit-rate"]')?.textContent, "Cache hit rate86.4%");

	const mixedRows = [...document.querySelectorAll('[data-testid="stats-detail"] ul:not([data-testid="antigravity-quota-windows"]) > li')];
	assert.equal(mixedRows.length, 2);
	assert.match(mixedRows[0]!.textContent ?? "", /27\.2k ctx/);
	assert.match(mixedRows[1]!.textContent ?? "", /9\.6k tok/);
});
