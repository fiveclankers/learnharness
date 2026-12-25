import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	clearCodexRateLimitSnapshot,
	getLatestCodexRateLimitSnapshot,
	recordCodexRateLimitHeaders,
} from "../src/agent/codex-rate-limit.ts";
import {
	extractChatGptAccountId,
	isCodexQuotaResponse,
	parseCodexRateLimitHeaders,
	parseCodexWhamUsage,
	type CodexQuotaResponse,
} from "../src/core/index.ts";
import { getCodexQuota, type CodexQuotaScope, type CodexQuotaServiceDeps } from "../src/server/codex-quota.ts";

const NOW_MS = Date.parse("2026-12-06T08:00:00.000Z");

function makeJwt(payload: unknown): string {
	const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
	const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
	return `${header}.${body}.sig`;
}

test("extractChatGptAccountId extracts nested auth claim, top-level claim, and safely rejects malformed JWTs", () => {
	const nestedJwt = makeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_nested_123" } });
	assert.equal(extractChatGptAccountId(nestedJwt), "acct_nested_123");

	const topLevelJwt = makeJwt({ chatgpt_account_id: "acct_top_456" });
	assert.equal(extractChatGptAccountId(topLevelJwt), "acct_top_456");

	assert.equal(extractChatGptAccountId(undefined), null);
	assert.equal(extractChatGptAccountId(""), null);
	assert.equal(extractChatGptAccountId("not-a-jwt"), null);
	assert.equal(extractChatGptAccountId("a.b.c.d"), null);
	assert.equal(extractChatGptAccountId("e30.!!!invalid-base64!!!.sig"), null);
	assert.equal(extractChatGptAccountId(makeJwt({ sub: "user_without_account" })), null);
});

test("parseCodexRateLimitHeaders parses 5h + weekly windows, resets, plan type, clamping, and missing headers", () => {
	const epochReset = Math.floor((NOW_MS + 3_600_000) / 1000);
	const headers = new Headers({
		"X-Codex-Plan-Type": "plus",
		"X-Codex-Primary-Used-Percent": "42.5",
		"X-Codex-Primary-Window-Minutes": "300",
		"X-Codex-Primary-Reset-At": String(epochReset),
		"X-Codex-Secondary-Used-Percent": "120",
		"X-Codex-Secondary-Window-Minutes": "10080",
		"X-Codex-Secondary-Reset-After-Seconds": "86400",
	});

	const parsed = parseCodexRateLimitHeaders(headers, NOW_MS);
	assert.ok(parsed);
	assert.equal(parsed.planType, "Plus");
	assert.equal(parsed.windows.length, 2);

	assert.deepEqual(parsed.windows[0], {
		id: "primary",
		label: "5h limit",
		usedPercent: 42.5,
		remainingFraction: 0.575,
		resetAt: new Date(epochReset * 1000).toISOString(),
		windowMinutes: 300,
	});
	assert.deepEqual(parsed.windows[1], {
		id: "secondary",
		label: "Weekly limit",
		usedPercent: 100,
		remainingFraction: 0,
		resetAt: new Date(NOW_MS + 86_400_000).toISOString(),
		windowMinutes: 10080,
	});

	const recordParsed = parseCodexRateLimitHeaders(
		{
			"x-codex-plan-type": "team",
			"x-codex-primary-used-percent": "-10",
			"x-codex-primary-window-minutes": "2880",
			"x-codex-primary-reset-at": "2026-12-08T00:00:00.000Z",
		},
		NOW_MS,
	);
	assert.ok(recordParsed);
	assert.equal(recordParsed.planType, "Team");
	assert.equal(recordParsed.windows[0]?.usedPercent, 0);
	assert.equal(recordParsed.windows[0]?.remainingFraction, 1);
	assert.equal(recordParsed.windows[0]?.label, "2d limit");
	assert.equal(recordParsed.windows[0]?.resetAt, "2026-12-08T00:00:00.000Z");

	assert.equal(parseCodexRateLimitHeaders({ "x-codex-plan-type": "pro" }, NOW_MS), null);
	assert.equal(parseCodexRateLimitHeaders(new Headers(), NOW_MS), null);
});

test("parseCodexWhamUsage parses primary, secondary, optional additional windows, and rejects invalid payloads", () => {
	const parsed = parseCodexWhamUsage(
		{
			plan_type: "pro",
			email: "learner@example.com",
			rate_limit: {
				primary_window: {
					used_percent: 20,
					limit_window_seconds: 18_000,
					reset_after_seconds: 7_200,
				},
				secondary_window: {
					used_percent: 55,
					limit_window_seconds: 604_800,
					reset_at: Math.floor((NOW_MS + 172_800_000) / 1000),
				},
			},
			code_review_rate_limit: {
				primary_window: {
					used_percent: 10,
					limit_window_seconds: 604_800,
					reset_after_seconds: 3_600,
				},
			},
		},
		NOW_MS,
	);

	assert.ok(parsed);
	assert.equal(parsed.planType, "Pro");
	assert.equal(parsed.accountLabel, "learner@example.com");
	assert.equal(parsed.windows.length, 3);
	assert.equal(parsed.windows[0]?.id, "primary");
	assert.equal(parsed.windows[0]?.label, "5h limit");
	assert.equal(parsed.windows[0]?.remainingFraction, 0.8);
	assert.equal(parsed.windows[0]?.windowMinutes, 300);
	assert.equal(parsed.windows[1]?.id, "secondary");
	assert.equal(parsed.windows[1]?.label, "Weekly limit");
	assert.equal(parsed.windows[1]?.remainingFraction, 0.45);
	assert.equal(parsed.windows[2]?.id, "code-review");

	assert.equal(parseCodexWhamUsage(null, NOW_MS), null);
	assert.equal(parseCodexWhamUsage({}, NOW_MS), null);
	assert.equal(parseCodexWhamUsage({ plan_type: "plus", rate_limit: {} }, NOW_MS), null);
});

test("isCodexQuotaResponse validates CodexQuotaResponse shape strictly", () => {
	const valid: CodexQuotaResponse = {
		available: true,
		source: "wham-usage",
		accountLabel: "learner@example.com",
		planType: "Plus",
		windows: [
			{
				id: "primary",
				label: "5h limit",
				remainingFraction: 0.75,
				usedPercent: 25,
				resetAt: null,
				windowMinutes: 300,
			},
		],
		fetchedAt: NOW_MS,
		stale: false,
		error: null,
	};
	assert.equal(isCodexQuotaResponse(valid), true);
	assert.equal(isCodexQuotaResponse({ ...valid, source: "other" }), false);
	assert.equal(isCodexQuotaResponse({ ...valid, windows: [{ id: "bad" }] }), false);
	assert.equal(isCodexQuotaResponse(null), false);
});

test("getCodexQuota covers disconnected, wham/usage + TTL cache, ?refresh=1, header fallback, and connectionId invalidation", async () => {
	clearCodexRateLimitSnapshot();

	let nowMs = NOW_MS;
	let connected = false;
	let connectionId = "conn-1";
	let fetchCalls = 0;
	let nextFetchImpl: typeof fetch = async () => {
		throw new Error("unexpected fetch");
	};
	const accessJwt = makeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_live_1" } });

	const deps: CodexQuotaServiceDeps = {
		now: () => nowMs,
		isConnected: () => connected,
		getStatus: () => ({
			available: true,
			pending: false,
			allowBackgroundUse: true,
			activeId: connected ? connectionId : null,
			accounts: connected ? [{ id: connectionId, email: "user@example.com", registration: "r1", connected: true, planEnabled: true }] : [],
			error: null,
		}),
		getModels: () => [{ id: "gpt-6.2-sol", provider: "chatgpt" } as unknown as Model<Api>],
		getScope: (modelId): CodexQuotaScope => ({
			connectionId,
			selectedModelId: modelId,
		}),
		getLease: async () => ({ apiKey: accessJwt, accountId: "acct_live_1" }),
		fetchImpl: async (input, init) => {
			fetchCalls++;
			return nextFetchImpl(input, init);
		},
	};

	// 1. Disconnected state
	const disconnected = await getCodexQuota(undefined, deps);
	assert.equal(disconnected.available, false);
	assert.equal(disconnected.source, "none");
	assert.equal(disconnected.error, "ChatGPT is not connected.");
	assert.equal(fetchCalls, 0);

	// 2. Active wham/usage success + TTL cache hit
	connected = true;
	let seenAuthHeader: string | undefined;
	let seenAccountHeader: string | undefined;
	nextFetchImpl = async (_input, init) => {
		const hdrs = init?.headers as Record<string, string>;
		seenAuthHeader = hdrs.Authorization;
		seenAccountHeader = hdrs["chatgpt-account-id"];
		return new Response(
			JSON.stringify({
				plan_type: "plus",
				email: "codex@example.com",
				rate_limit: {
					primary_window: { used_percent: 30, limit_window_seconds: 18_000, reset_after_seconds: 1_800 },
					secondary_window: { used_percent: 15, limit_window_seconds: 604_800, reset_after_seconds: 86_400 },
				},
			}),
			{ status: 200, headers: { "content-type": "application/json" } },
		);
	};

	const first = await getCodexQuota(undefined, deps);
	assert.equal(first.available, true);
	assert.equal(first.source, "wham-usage");
	assert.equal(first.accountLabel, "codex@example.com");
	assert.equal(first.planType, "Plus");
	assert.equal(first.windows.length, 2);
	assert.equal(first.windows[0]?.remainingFraction, 0.7);
	assert.equal(seenAuthHeader, `Bearer ${accessJwt}`);
	assert.equal(seenAccountHeader, "acct_live_1");
	assert.equal(fetchCalls, 1);

	// Within 120s TTL -> cache hit, no extra fetch
	nowMs += 30_000;
	const cachedHit = await getCodexQuota(undefined, deps);
	assert.equal(cachedHit.source, "wham-usage");
	assert.equal(fetchCalls, 1);

	// 3. ?refresh=1 bypasses TTL cache
	nextFetchImpl = async () =>
		new Response(
			JSON.stringify({
				plan_type: "plus",
				email: "codex@example.com",
				rate_limit: {
					primary_window: { used_percent: 45, limit_window_seconds: 18_000, reset_after_seconds: 1_200 },
				},
			}),
			{ status: 200, headers: { "content-type": "application/json" } },
		);
	const refreshed = await getCodexQuota({ refresh: true }, deps);
	assert.equal(fetchCalls, 2);
	assert.equal(refreshed.windows[0]?.usedPercent, 45);

	// 4. wham/usage failure after TTL expires falls back to captured x-codex-* header snapshot
	nowMs += 130_000;
	recordCodexRateLimitHeaders(
		connectionId,
		{
			"x-codex-plan-type": "plus",
			"x-codex-primary-used-percent": "62",
			"x-codex-primary-window-minutes": "300",
			"x-codex-primary-reset-after-seconds": "900",
		},
		nowMs - 70_000, // older than 60s fast-path so active wham/usage poll is attempted
	);
	nextFetchImpl = async () => new Response("upstream error", { status: 502 });
	const headerFallback = await getCodexQuota({ refresh: true }, deps);
	assert.equal(fetchCalls, 3);
	assert.equal(headerFallback.available, true);
	assert.equal(headerFallback.source, "response-headers");
	assert.equal(headerFallback.windows[0]?.usedPercent, 62);
	assert.equal(headerFallback.stale, true);

	// Fresh passive header (< 60s and newer than cache) returns immediately without fetching
	nowMs += 5_000;
	recordCodexRateLimitHeaders(
		connectionId,
		{
			"x-codex-plan-type": "plus",
			"x-codex-primary-used-percent": "68",
			"x-codex-primary-window-minutes": "300",
		},
		nowMs - 2_000,
	);
	const fastHeaders = await getCodexQuota(undefined, deps);
	assert.equal(fetchCalls, 3);
	assert.equal(fastHeaders.source, "response-headers");
	assert.equal(fastHeaders.windows[0]?.usedPercent, 68);
	assert.equal(fastHeaders.stale, false);

	// 5. connectionId change invalidates stale cache and isolates header snapshots
	connectionId = "conn-2";
	nextFetchImpl = async () => new Response(`bad token Bearer ${accessJwt}`, { status: 401 });
	const invalidated = await getCodexQuota(undefined, deps);
	assert.equal(fetchCalls, 4);
	assert.equal(invalidated.available, false);
	assert.equal(invalidated.source, "none");
	assert.equal(invalidated.error, "Run a ChatGPT turn or retry Refresh to load usage limits.");
	assert(!invalidated.error?.includes(accessJwt));

	clearCodexRateLimitSnapshot();
});

after(() => {
	clearCodexRateLimitSnapshot();
});

test("recordCodexRateLimitHeaders captures x-codex-* headers safely by account id", () => {
	clearCodexRateLimitSnapshot();
	const headers = new Headers({
		"x-codex-plan-type": "plus",
		"x-codex-primary-used-percent": "82",
		"x-codex-primary-window-minutes": "300",
		"x-codex-primary-reset-after-seconds": "600",
		"x-codex-secondary-used-percent": "35",
		"x-codex-secondary-window-minutes": "10080",
	});
	recordCodexRateLimitHeaders("fixture-chatgpt-account", headers, NOW_MS);
	const captured = getLatestCodexRateLimitSnapshot("fixture-chatgpt-account");
	assert.ok(captured);
	assert.equal(captured.connectionId, "fixture-chatgpt-account");
	assert.equal(captured.planType, "Plus");
	assert.equal(captured.windows.length, 2);
	assert.equal(captured.windows[0]?.id, "primary");
	assert.equal(captured.windows[0]?.usedPercent, 82);
	assert.equal(captured.windows[0]?.remainingFraction, 0.18);
	assert.equal(captured.windows[1]?.id, "secondary");
	assert.equal(captured.windows[1]?.usedPercent, 35);
});
