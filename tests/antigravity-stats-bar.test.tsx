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

test("contextLimitForModel keeps upstream CLI window semantics for Antigravity and Claude Code", () => {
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
		null,
	);
	assert.equal(contextLimitForModel(`${ANTIGRAVITY_PROVIDER}:gemini-2.5-pro`, limits, null), null);
	assert.equal(contextLimitForModel("claude-code:opus", limits, null), null);
});

test("Antigravity StatsBar lazily fetches quota on popover open, supports refresh, and renders stale/unavailable states", async () => {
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
		throw new Error(`Unexpected fetch: ${url}`);
	};

	const turns: TurnUsage[] = [
		{
			id: "t1",
			messageId: "m1",
			model: `${ANTIGRAVITY_PROVIDER}:gemini-2.5-pro`,
			steps: [],
			at: "2026-12-01T12:00:00Z",
		},
	];

	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	await act(async () => {
		root!.render(<StatsBar chatId="agy-chat" turns={turns} contextTokens={120_000} />);
	});

	assert.equal(quotaCalls.length, 0);

	await act(async () => {
		host!.querySelector<HTMLButtonElement>('[data-testid="stats-summary"]')!.click();
	});

	assert.deepEqual(quotaCalls, ["/api/antigravity/quota"]);
	assert.ok(document.querySelector('[data-testid="antigravity-quota-section"]'));
	assert.equal(document.querySelector('[data-testid="antigravity-quota-account"]')?.textContent, "primary@example.com");
	assert.match(document.querySelector('[data-testid="antigravity-quota-window-gemini_5h"]')?.textContent ?? "", /75% left/);
	assert.match(document.querySelector('[data-testid="antigravity-quota-window-gemini_5h"]')?.textContent ?? "", /resets in 2h 15m/);
	assert.equal(document.querySelector('[data-testid="antigravity-quota-stale"]'), null);

	quotaPayload = { ...quotaPayload, stale: true, error: "Temporary timeout" };
	await act(async () => {
		document.querySelector<HTMLButtonElement>('[data-testid="antigravity-quota-refresh"]')!.click();
	});
	assert.deepEqual(quotaCalls, ["/api/antigravity/quota", "/api/antigravity/quota?refresh=1"]);
	assert.equal(document.querySelector('[data-testid="antigravity-quota-stale"]')?.textContent, "Stale");

	quotaPayload = { ...quotaPayload, available: false, stale: false, windows: [], error: "Not signed in" };
	await act(async () => {
		document.querySelector<HTMLButtonElement>('[data-testid="antigravity-quota-refresh"]')!.click();
	});
	assert.match(document.querySelector('[data-testid="antigravity-quota-unavailable"]')?.textContent ?? "", /Limits unavailable/);
});
