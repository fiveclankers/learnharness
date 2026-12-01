import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import { chatStore } from "../src/store/chats.ts";
import { graphStore } from "../src/store/graph.ts";
import { PATHS, SOURCES_FILE } from "../config.ts";
import { callCost, jobCost, sessionCost, turnCost } from "../src/server/pricing.ts";
import { hasMeasuredTurnUsage, isAntigravityTurn, sessionCacheHitRate, summarizeAcpSessionUsage, sumSteps } from "../src/core/prices.ts";
import type { CallUsage, ExtractionRunUsage, JobRecord, TurnUsage } from "../src/core/contracts.ts";

const call = (over: Partial<CallUsage> = {}): CallUsage => ({
	inputTokens: 0, outputTokens: 0, cacheReadTokens: undefined,
	cacheWriteTokens: undefined, reasoningTokens: undefined, ...over,
});

test("sumSteps: absent stays absent; unknown long-cache detail stays unknown", () => {
	const sum = sumSteps([call({ inputTokens: 100, outputTokens: 20 }), call({ inputTokens: 50, outputTokens: 10, cacheReadTokens: 30 })]);
	assert.equal(sum.inputTokens, 150);
	assert.equal(sum.outputTokens, 30);
	assert.equal(sum.cacheReadTokens, 30);
	assert.equal(sum.cacheWriteTokens, undefined);
	assert.equal(sumSteps([call({ inputTokens: undefined, outputTokens: undefined })]).inputTokens, undefined);
	assert.equal(sumSteps([call({ cacheWriteTokens: 10 }), call({ cacheWriteTokens: 20, cacheWrite1hTokens: 5 })]).cacheWrite1hTokens, undefined);
});

test("callCost prices normalized fresh input directly, without subtracting caches again", () => {
	const cost = callCost(call({ inputTokens: 100_000, outputTokens: 20_000, cacheReadTokens: 10_000 }), "openrouter:z-ai/glm-5.3-flash");
	assert.ok(cost !== null);
	assert.ok(Math.abs(cost - (0.015 + 0.0003 + 0.01)) < 1e-9);
	assert.equal(callCost(call({ inputTokens: 10_000, outputTokens: 1_000, cacheReadTokens: 70_000 }), "openrouter:openai/gpt-6.1-sol"), 0.037);
});

test("cache writes: precise short/one-hour costs and honest unknown historical splits", () => {
	const usage = call({ inputTokens: 1_000_000, cacheWriteTokens: 500_000, cacheWrite1hTokens: 0 });
	assert.equal(callCost(usage, "anthropic:claude-haiku-4-5"), 1.625);
	assert.equal(callCost({ ...usage, cacheWrite1hTokens: 200_000 }, "anthropic:claude-haiku-4-5"), 1.775);
	assert.equal(callCost({ ...usage, cacheWrite1hTokens: undefined }, "anthropic:claude-haiku-4-5"), null);
});

test("unknown model, absent or invalid required usage is null, never fake zero", () => {
	assert.equal(callCost(call(), "not/a-model"), null);
	assert.equal(callCost(call({ outputTokens: undefined }), "openai:gpt-5"), null);
	for (const value of [-1, NaN, Infinity]) assert.equal(callCost(call({ inputTokens: value }), "openai:gpt-5"), null);
});

test("turn/session costs sum calls and count unpriced separately", () => {
	const turn: TurnUsage = { id: "t1", messageId: "m1", at: "x", model: "openrouter:z-ai/glm-5.3-flash", steps: [call({ inputTokens: 10_000, outputTokens: 2_000 }), call({ inputTokens: 12_000, outputTokens: 1_000 })] };
	const totals = sessionCost({ turns: [turn, { ...turn, id: "t2", model: "not/a-model" }] });
	assert.equal(totals.unpriced, 1);
	assert.equal(totals.cost, turnCost(turn));
	assert.equal(totals.turnCosts.t1, totals.cost);
	assert.equal(totals.turnCosts.t2, null);
});

test("legacy flat-rate jobs remain priceable; missing usage stays absent", () => {
	assert.equal(jobCost({}), null);
	const job: Pick<JobRecord, "usage"> = { usage: { model: "openrouter:z-ai/glm-5.3-flash", inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, steps: 4 } };
	assert.ok(jobCost(job)! > 0);
});

test("appendTurnUsage: idempotent per turn; continuations survive saveMessages; list omits log", () => {
	const record = chatStore.createChat("usage fixture");
	try {
		const entry: TurnUsage = { id: "turn_1", messageId: "msg_a", at: "x", model: "openai:gpt-5", steps: [call({ inputTokens: 100, outputTokens: 10, cacheWrite1hTokens: 0 })] };
		chatStore.appendTurnUsage(record.id, entry);
		chatStore.appendTurnUsage(record.id, entry);
		chatStore.appendTurnUsage(record.id, { ...entry, id: "turn_2" });
		assert.equal(chatStore.getChat(record.id)?.turns?.length, 2);
		chatStore.saveMessages(record.id, [{ id: "msg_a", role: "user", content: "fixture", timestamp: 1 }]);
		assert.deepEqual(chatStore.getChat(record.id)?.turns?.[0]?.steps, JSON.parse(JSON.stringify(entry.steps)));
		assert.equal(chatStore.getChat(record.id)?.turns?.length, 2);
		assert.equal("turns" in chatStore.listChats().find((c) => c.id === record.id)!, false);
	} finally { fs.unlinkSync(`${PATHS.chats}/${record.id}.json`); }
});

const runEntry = (startedAt: number): ExtractionRunUsage => ({
	startedAt, at: "2026-09-09T00:00:00Z", durationMs: 42_000,
	stats: { nodes: 1, chains: 2 }, stages: {
		extractor: { model: "openai:gpt-5", steps: [call({ inputTokens: 100, outputTokens: 10 })] },
		auditor: { model: "openai:gpt-5", steps: [call({ inputTokens: 50, outputTokens: 5 })] },
	},
});

test("appendExtractionUsage: idempotent; failed runs persist; list omits log", () => {
	const record = chatStore.createChat("extraction usage fixture");
	try {
		chatStore.appendExtractionUsage(record.id, runEntry(1));
		chatStore.appendExtractionUsage(record.id, runEntry(1));
		chatStore.appendExtractionUsage(record.id, runEntry(2));
		chatStore.appendExtractionUsage(record.id, { ...runEntry(3), stats: undefined });
		assert.equal(chatStore.getChat(record.id)?.extractions?.length, 3);
		assert.equal(chatStore.getChat(record.id)?.extractions?.at(-1)?.stats, undefined);
		assert.equal("extractions" in chatStore.listChats().find((c) => c.id === record.id)!, false);
	} finally { fs.unlinkSync(`${PATHS.chats}/${record.id}.json`); }
});

test("appendSourceUsage: idempotent; reimport keeps history; absent source is a no-op", () => {
	fs.mkdirSync(PATHS.graph, { recursive: true });
	const backup = fs.existsSync(SOURCES_FILE) ? fs.readFileSync(SOURCES_FILE) : undefined;
	try {
		const id = "src_usagetest01";
		graphStore.upsertSource({ id, filePath: "/fixture/notes.md", importedAt: "2026-09-13T00:00:00Z" });
		graphStore.appendSourceUsage(id, runEntry(1));
		graphStore.appendSourceUsage(id, runEntry(1));
		graphStore.appendSourceUsage(id, runEntry(2));
		assert.equal(graphStore.readSources().find((s) => s.id === id)?.extractions?.length, 2);
		graphStore.upsertSource({ id, filePath: "/fixture/notes.md", importedAt: "2026-09-14T00:00:00Z" });
		assert.equal(graphStore.readSources().find((s) => s.id === id)?.extractions?.length, 2);
		graphStore.appendSourceUsage("src_missing", runEntry(1));
	} finally {
		if (backup) fs.writeFileSync(SOURCES_FILE, backup);
		else fs.rmSync(SOURCES_FILE, { force: true });
	}
});

test("summarizeAcpSessionUsage: measured vs legacy all-zero, partial coverage, reasoning not double-counted, weighted cache hit rate, reported costs", () => {
	const agyTurn = (id: string, over: Partial<TurnUsage> = {}): TurnUsage => ({
		id,
		messageId: `m_${id}`,
		at: "2026-12-01T00:00:00Z",
		model: "antigravity:gemini-2.5-pro",
		steps: [call({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 })],
		...over,
	});
	const apiTurn: TurnUsage = {
		id: "api_1",
		messageId: "m_api_1",
		at: "2026-12-01T00:00:00Z",
		model: "openai:gpt-5",
		steps: [call({ inputTokens: 500, outputTokens: 100 })],
	};

	assert.equal(isAntigravityTurn(agyTurn("a")), true);
	assert.equal(isAntigravityTurn(apiTurn), false);
	assert.equal(hasMeasuredTurnUsage(apiTurn), true);
	assert.equal(hasMeasuredTurnUsage({ ...apiTurn, steps: [] }), false);

	// Legacy all-zero Antigravity turn without acpUsageReported is unmeasured.
	const legacyZero = agyTurn("legacy_zero");
	assert.equal(hasMeasuredTurnUsage(legacyZero), false);
	// Explicit-zero ACP turn (acpUsageReported: true) IS measured.
	const explicitZero = agyTurn("explicit_zero", { acpUsageReported: true });
	assert.equal(hasMeasuredTurnUsage(explicitZero), true);
	// Legacy salvaged positive-token turn without acpUsageReported counts as measured.
	const legacySalvaged = agyTurn("legacy_pos", {
		steps: [call({ inputTokens: 1_000, outputTokens: 500, cacheReadTokens: 3_000, cacheWriteTokens: 0, reasoningTokens: 200 })],
	});
	assert.equal(hasMeasuredTurnUsage(legacySalvaged), true);

	const zeroSummary = summarizeAcpSessionUsage([legacyZero, apiTurn]);
	assert.deepEqual(zeroSummary, {
		acpTurnCount: 1,
		measuredTurnCount: 0,
		contextOnlyTurnCount: 0,
		unmeasuredTurnCount: 1,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		reasoningTokens: 0,
		totalTokens: 0,
		cacheHitRate: null,
		reportedCosts: [],
	});

	// Partial coverage + reasoning inside output (never double-counted) + weighted cache hit rate.
	const measuredTurn2 = agyTurn("measured_2", {
		acpUsageReported: true,
		steps: [call({ inputTokens: 2_000, outputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 1_000, reasoningTokens: 400 })],
		reportedCost: { amount: 0.015, currency: "USD" },
	});
	const measuredTurn1 = { ...legacySalvaged, reportedCost: { amount: 0.025, currency: "usd" } };
	const eurTurn = agyTurn("eur_turn", {
		acpUsageReported: true,
		steps: [call({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 })],
		reportedCost: { amount: 0.03, currency: "EUR" },
	});

	const partial = summarizeAcpSessionUsage([legacyZero, measuredTurn1, measuredTurn2, eurTurn, apiTurn]);
	assert.equal(partial.acpTurnCount, 4);
	assert.equal(partial.measuredTurnCount, 3);
	assert.equal(partial.unmeasuredTurnCount, 1);
	assert.equal(partial.inputTokens, 3_000);
	assert.equal(partial.outputTokens, 1_500);
	assert.equal(partial.cacheReadTokens, 3_000);
	assert.equal(partial.cacheWriteTokens, 1_000);
	assert.equal(partial.reasoningTokens, 600);
	// totalTokens = 3000 + 1500 + 3000 + 1000 = 8500 (reasoning 600 is inside output 1500).
	assert.equal(partial.totalTokens, 8_500);
	// weighted cacheHitRate = 3000 / (3000 + 3000 + 1000) = 3000 / 7000
	assert.ok(partial.cacheHitRate !== null && Math.abs(partial.cacheHitRate - 3_000 / 7_000) < 1e-12);
	assert.deepEqual(partial.reportedCosts, [
		{ currency: "USD", amount: 0.04 },
		{ currency: "EUR", amount: 0.03 },
	]);

	// Measured prompt tokens > 0 with zero cacheRead yields explicit 0 cacheHitRate.
	const noCache = summarizeAcpSessionUsage([
		agyTurn("no_cache", { acpUsageReported: true, steps: [call({ inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 0 })] }),
	]);
	assert.equal(noCache.cacheHitRate, 0);
	// sessionCacheHitRate stays honest when legacy all-zero Antigravity turn is present.
	assert.equal(sessionCacheHitRate({ turns: [legacyZero, legacySalvaged] }), 3_000 / 4_000);

	// Parked / context-only ACP turns (with acpContext and no measured tokens) count in contextOnlyTurnCount, not unmeasuredTurnCount.
	const parkedEmptySteps = agyTurn("parked_empty", {
		steps: [],
		acpContext: { used: 27_170, size: 1_048_576 },
	});
	const parkedZeroStep = agyTurn("parked_zero", {
		acpContext: { used: 0, size: 1_048_576 },
	});
	assert.equal(hasMeasuredTurnUsage(parkedEmptySteps), false);
	assert.equal(hasMeasuredTurnUsage(parkedZeroStep), false);

	const parkedOnly = summarizeAcpSessionUsage([parkedEmptySteps, parkedZeroStep]);
	assert.deepEqual(parkedOnly, {
		acpTurnCount: 2,
		measuredTurnCount: 0,
		contextOnlyTurnCount: 2,
		unmeasuredTurnCount: 0,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		reasoningTokens: 0,
		totalTokens: 0,
		cacheHitRate: null,
		reportedCosts: [],
	});

	// Mixed parked + settled ACP turns: no false unmeasuredTurnCount, and settled turn with acpContext stays in measuredTurnCount.
	const settledWithContext = agyTurn("settled_ctx", {
		acpUsageReported: true,
		acpContext: { used: 37_905, size: 1_048_576 },
		steps: [call({ inputTokens: 1_000, outputTokens: 500, cacheReadTokens: 3_000, cacheWriteTokens: 0 })],
	});
	const mixedLive = summarizeAcpSessionUsage([parkedEmptySteps, parkedZeroStep, settledWithContext]);
	assert.equal(mixedLive.acpTurnCount, 3);
	assert.equal(mixedLive.measuredTurnCount, 1);
	assert.equal(mixedLive.contextOnlyTurnCount, 2);
	assert.equal(mixedLive.unmeasuredTurnCount, 0);
	assert.equal(mixedLive.totalTokens, 4_500);
	assert.equal(mixedLive.cacheHitRate, 3_000 / 4_000);
	assert.equal(sessionCacheHitRate({ turns: [parkedEmptySteps, parkedZeroStep, settledWithContext] }), 3_000 / 4_000);

	// Mixed with a truly legacy unmeasured turn preserves 3-way split.
	const mixedWithLegacy = summarizeAcpSessionUsage([legacyZero, parkedEmptySteps, settledWithContext]);
	assert.equal(mixedWithLegacy.acpTurnCount, 3);
	assert.equal(mixedWithLegacy.measuredTurnCount, 1);
	assert.equal(mixedWithLegacy.contextOnlyTurnCount, 1);
	assert.equal(mixedWithLegacy.unmeasuredTurnCount, 1);
});
