import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { measuredContextTokens, newCompactionMarker, type LhMessage } from "../src/core/index.ts";
import { SessionModel } from "../components/session-core.ts";

function assistant(id: string, stopReason: AssistantMessage["stopReason"] = "stop", total = 999_999): LhMessage {
	return { id, role: "assistant", content: [{ type: "text", text: "fixture" }], api: "openai-completions", provider: "openrouter", model: "fixture", stopReason, timestamp: 1,
		usage: { input: 10_000, output: 1_000, cacheRead: 70_000, cacheWrite: 2_000, reasoning: 500, totalTokens: total, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } as LhMessage;
}
const marker = () => newCompactionMarker("educational summary", { firstKeptMessageId: "old", tokensBefore: 110_001, at: "fixture" });

test("meter sums four disjoint fields, ignoring reasoning subset and totalTokens overrides", () => {
	assert.equal(measuredContextTokens([assistant("old")]), 83_000);
	assert.equal(measuredContextTokens([]), null);
	for (const stop of ["stop", "length", "toolUse"] as const) assert.equal(measuredContextTokens([assistant("a", stop)]), 83_000);
});

test("newest marker invalidates retained pre-cut usage; summarizer money log cannot supply a measurement", () => {
	const old = assistant("old");
	assert.equal(measuredContextTokens([old, marker()]), null);
	assert.equal(measuredContextTokens([old, marker(), assistant("fresh")]), 83_000);
	assert.equal(measuredContextTokens([old, marker(), assistant("fresh"), marker()]), null);
	// The summarizer is logged as a money-channel turn, never an assistant
	// in the native conversation list. No money-channel input exists here.
});

test("errors, aborts, all-zero/invalid usage and unfinished slots preserve the previous valid reading", () => {
	const old = assistant("old");
	for (const stop of ["error", "aborted"] as const) assert.equal(measuredContextTokens([old, assistant("bad", stop)]), 83_000);
	const zero = assistant("zero") as AssistantMessage & { id: string };
	zero.usage = { ...zero.usage, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	assert.equal(measuredContextTokens([old, zero]), 83_000);
	assert.equal(measuredContextTokens([zero]), null);
	assert.equal(measuredContextTokens([old, assistant("partial")], new Set(["partial"])), 83_000);
	assert.equal(measuredContextTokens([marker(), assistant("bad", "error")]), null);
});

test("live terminal-looking message_update is not completion; each message_end updates immediately", () => {
	const model = new SessionModel({ chatId: "fixture", initialMessages: [assistant("old")] });
	const fresh = assistant("live") as AssistantMessage & { id: string };
	fresh.usage = { ...fresh.usage, input: 20_000 };
	model.applyWireEvent({ type: "message_start", message: fresh });
	model.applyWireEvent({ type: "message_update", message: fresh });
	assert.equal(model.getState().contextTokens, 83_000);
	model.applyWireEvent({ type: "message_end", message: fresh });
	assert.equal(model.getState().contextTokens, 93_000);
	model.applyWireEvent({ type: "message_start", message: assistant("next") });
	assert.equal(model.getState().contextTokens, 93_000);
	model.applyWireEvent({ type: "message_end", message: assistant("next", "toolUse") });
	assert.equal(model.getState().contextTokens, 83_000);
	model.setMessages([assistant("old"), marker()]);
	assert.equal(model.getState().contextTokens, null);
});

test("ACP acpContextUsed is preferred over usage buckets, preserves explicit 0, tracks shrinks, and respects compaction and incomplete exclusion", () => {
	const acp = (id: string, acpContextUsed: number | undefined, stopReason: AssistantMessage["stopReason"] = "stop"): LhMessage => ({
		...(assistant(id, stopReason) as AssistantMessage & { id: string }),
		provider: "antigravity",
		model: "gemini-2.5-pro",
		...(acpContextUsed !== undefined ? { acpContextUsed } : {}),
	});
	// Prefers acpContextUsed over Pi usage buckets (which sum to 83_000 in assistant()).
	assert.equal(measuredContextTokens([acp("a1", 12_400)]), 12_400);
	// Explicit 0 (e.g. fresh ACP session) is preserved rather than skipped or falling back to usage buckets.
	const acpZeroWithEmptyUsage: LhMessage = {
		id: "z1",
		role: "assistant",
		content: [{ type: "text", text: "hi" }],
		api: "antigravity-acp",
		provider: "antigravity",
		model: "gemini-2.5-pro",
		stopReason: "stop",
		timestamp: 1,
		acpContextUsed: 0,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	};
	assert.equal(measuredContextTokens([acp("prev", 45_000), acpZeroWithEmptyUsage]), 0);
	// Tracks shrinks across completed turns.
	assert.equal(measuredContextTokens([acp("big", 90_000, "toolUse"), acp("small", 35_000, "stop")]), 35_000);
	// Incomplete slots are excluded, preserving the prior reading.
	assert.equal(measuredContextTokens([acp("done", 40_000), acp("live", 55_000)], new Set(["live"])), 40_000);
	// Error/aborted turns do not override prior readings.
	assert.equal(measuredContextTokens([acp("done", 40_000), acp("err", 99_000, "error")]), 40_000);
	// Compaction markers invalidate earlier acpContextUsed readings.
	assert.equal(measuredContextTokens([acp("old", 40_000), marker()]), null);
	assert.equal(measuredContextTokens([acp("old", 40_000), marker(), acp("post", 8_000)]), 8_000);
});
