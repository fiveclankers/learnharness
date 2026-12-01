import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { Type } from "typebox";
import { Agent } from "@earendil-works/pi-agent-core";
import { normalizeContext, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";

assert.equal(process.env.NODE_ENV, "test");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lh-agy-usage-suite-"));
process.env.LH_DATA_DIR = path.join(scratch, "data");
process.env.LH_AUTH_FILE = path.join(scratch, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const {
	configureAntigravitySpawnForTest,
	extractAcpContextUpdate,
	extractAcpUsage,
	probeAntigravityModels,
} = await import("../src/agent/antigravity-acp/acp-client.ts");
const { closeAntigravityRuns, findRun } = await import("../src/agent/antigravity-acp/run.ts");
const {
	configureAntigravityPreferences,
	configureAntigravityTestDeps,
	refreshAntigravity,
	resetAntigravityStateForTests,
} = await import("../src/agent/antigravity-acp/state.ts");
const { streamAntigravity } = await import("../src/agent/antigravity-acp/stream.ts");
const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { toLlmMessages } = await import("../src/core/native-messages.ts");
const { ANTIGRAVITY_PROVIDER } = await import("../src/core/contracts/antigravity.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { writeSettings } = await import("../src/store/settings.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");

type AcpAssistantMessage = AssistantMessage & {
	cliContextWindow?: number;
	acpContextUsed?: number;
	acpUsageReported?: boolean;
	acpCost?: { amount: number; currency: string };
};

const FIXTURE = path.resolve("tests/fixtures/antigravity/fake-acp.mjs");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

after(() => {
	fs.rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
	if (process.platform === "win32") {
		configureAntigravitySpawnForTest((binary, args) =>
			binary.path.endsWith(".mjs")
				? { command: process.execPath, args: [binary.path, ...args] }
				: { command: binary.path, args },
		);
	}
});

afterEach(() => {
	closeAntigravityRuns();
	configureAntigravitySpawnForTest(null);
	resetAntigravityStateForTests();
	delete process.env.FAKE_ACP_LOG;
	delete process.env.FAKE_ACP_INIT_USAGE_JSON;
	delete process.env.FAKE_ACP_PROMPT_USAGE_JSON;
	delete process.env.FAKE_ACP_UPDATE_USAGE_JSON;
	while (tempDirs.length) {
		fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

async function setupFakeAntigravity() {
	const dir = makeTempDir("agy-usage-");
	const logPath = path.join(dir, "acp.log");
	process.env.FAKE_ACP_LOG = logPath;
	const binary = { path: FIXTURE, kind: "cli" as const };
	const discovered = await probeAntigravityModels(binary);
	fs.writeFileSync(logPath, "");
	configureAntigravityPreferences(() => ({ enabled: true, allowBackgroundUse: true }));
	configureAntigravityTestDeps({
		resolveBinary: async () => binary,
		tokenPresent: async () => true,
		probeModels: async () => discovered,
	});
	await refreshAntigravity(true);
	return { logPath, model: discovered[0] as Model<Api> };
}

test("extractAcpContextUpdate and extractAcpUsage validate fields and preserve explicit zeros", () => {
	assert.equal(extractAcpContextUpdate(null), undefined);
	assert.equal(extractAcpContextUpdate({ sessionUpdate: "agent_message_chunk", used: 10 }), undefined);
	assert.equal(extractAcpContextUpdate({ sessionUpdate: "usage_update", used: -1, size: 100 }), undefined);
	assert.equal(extractAcpContextUpdate({ sessionUpdate: "usage_update", used: Number.NaN, size: 100 }), undefined);

	assert.deepEqual(
		extractAcpContextUpdate({
			sessionUpdate: "usage_update",
			used: 0,
			size: 1048576,
			cost: { amount: 0, currency: "USD" },
		}),
		{ used: 0, size: 1048576, cost: { amount: 0, currency: "USD" } },
	);

	// Invalid optional size/cost omitted while preserving valid used
	assert.deepEqual(
		extractAcpContextUpdate({
			sessionUpdate: "usage_update",
			used: 420,
			size: 0,
			cost: { amount: -5, currency: "USD" },
		}),
		{ used: 420 },
	);
	assert.deepEqual(
		extractAcpContextUpdate({
			sessionUpdate: "usage_update",
			used: 420,
			size: 12.5,
			cost: { amount: 1.5, currency: "   " },
		}),
		{ used: 420 },
	);

	// Explicit zeros in extractAcpUsage
	assert.deepEqual(
		extractAcpUsage({
			usage: {
				inputTokens: 0,
				outputTokens: 0,
				cachedReadTokens: 0,
				cachedWriteTokens: 0,
				thoughtTokens: 0,
				totalTokens: 0,
			},
		}),
		{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
	);
});

test("multi-step tool turn records context across parked steps and billed usage/cost ONCE on terminal step", async () => {
	process.env.FAKE_ACP_INIT_USAGE_JSON = JSON.stringify({
		sessionUpdate: "usage_update",
		used: 0,
		size: 1048576,
	});
	const { model } = await setupFakeAntigravity();

	let lookupCalls = 0;
	const agent = new Agent({
		sessionId: "chat-agy-multistep-usage",
		initialState: {
			model,
			systemPrompt: "Tutor",
			tools: [
				{
					name: "lookup",
					label: "Lookup",
					description: "Lookup topic",
					parameters: Type.Object({ topic: Type.String() }),
					execute: async (_id, params) => {
						lookupCalls++;
						return {
							content: [{ type: "text", text: `fact-${lookupCalls}:${(params as { topic: string }).topic}` }],
							details: {},
						};
					},
				},
			],
		},
		streamFn: streamAntigravity(() => false),
	});

	const script = {
		toolCalls: [
			{
				name: "lookup",
				arguments: { topic: "one" },
				afterUpdates: [{ sessionUpdate: "usage_update", used: 4100, size: 1048576 }],
			},
			{
				name: "lookup",
				arguments: { topic: "two" },
				afterUpdates: [{ sessionUpdate: "usage_update", used: 9524, size: 1048576, cost: { amount: 0.015, currency: "USD" } }],
			},
		],
		response: {
			usage: {
				inputTokens: 9501,
				outputTokens: 23,
				cachedReadTokens: 0,
				cachedWriteTokens: 0,
				thoughtTokens: 21,
				totalTokens: 9524,
			},
		},
	};

	await agent.prompt(`Run multi-step [usage-script:${JSON.stringify(script)}]`);

	assert.equal(lookupCalls, 2);
	const assistants = agent.state.messages.filter((m) => m.role === "assistant") as AcpAssistantMessage[];
	assert.equal(assistants.length, 3);

	// Step 1 (parked tool call 1): initial context { used: 0, size: 1048576 }, zero unbilled tokens
	assert.equal(assistants[0]!.stopReason, "toolUse");
	assert.equal(assistants[0]!.acpContextUsed, 0);
	assert.equal(assistants[0]!.cliContextWindow, 1048576);
	assert.equal(assistants[0]!.acpUsageReported, undefined);
	assert.equal(assistants[0]!.acpCost, undefined);
	assert.equal(assistants[0]!.usage.totalTokens, 0);

	// Step 2 (parked tool call 2): updated context carried across resume, still zero unbilled tokens
	assert.equal(assistants[1]!.stopReason, "toolUse");
	assert.equal(assistants[1]!.acpContextUsed, 4100);
	assert.equal(assistants[1]!.cliContextWindow, 1048576);
	assert.equal(assistants[1]!.acpUsageReported, undefined);
	assert.equal(assistants[1]!.acpCost, undefined);
	assert.equal(assistants[1]!.usage.totalTokens, 0);

	// Step 3 (terminal step): measured tokens & cost recorded ONCE
	assert.equal(assistants[2]!.stopReason, "stop");
	assert.equal(assistants[2]!.acpUsageReported, true);
	assert.equal(assistants[2]!.acpContextUsed, 9524);
	assert.equal(assistants[2]!.cliContextWindow, 1048576);
	assert.deepEqual(assistants[2]!.acpCost, { amount: 0.015, currency: "USD" });
	assert.equal(assistants[2]!.usage.input, 9501);
	assert.equal(assistants[2]!.usage.output, 23);
	assert.equal(assistants[2]!.usage.cacheRead, 0);
	assert.equal(assistants[2]!.usage.cacheWrite, 0);
	assert.equal(assistants[2]!.usage.reasoning, 21);
	assert.equal(assistants[2]!.usage.totalTokens, 9524);

	// Verify toLlmMessages strips all ACP/CLI app-only metadata
	const stripped = toLlmMessages(assistants as never);
	for (const msg of stripped) {
		const record = msg as unknown as Record<string, unknown>;
		assert.equal("cliContextWindow" in record, false);
		assert.equal("acpContextUsed" in record, false);
		assert.equal("acpUsageReported" in record, false);
		assert.equal("acpCost" in record, false);
	}
});

test("warm ACP session computes per-prompt tokens, handles duplicates/currency-change/decreases, and resets on fresh session", async () => {
	const { logPath, model } = await setupFakeAntigravity();
	const streamFn = streamAntigravity(() => false);
	const sid = "chat-agy-warm-cost";

	// Prompt 1
	const s1 = {
		updates: [{ sessionUpdate: "usage_update", used: 9524, size: 1048576, cost: { amount: 0.01, currency: "USD" } }],
		response: {
			usage: { inputTokens: 9501, outputTokens: 23, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 21, totalTokens: 9524 },
		},
		text: "p1",
	};
	const u1 = { role: "user" as const, content: `[usage-script:${JSON.stringify(s1)}]`, timestamp: 1 };
	const r1 = (await streamFn(model, normalizeContext({ systemPrompt: "Sys", messages: [u1], tools: [] }), { sessionId: sid }).result()) as AcpAssistantMessage;
	assert.equal(r1.acpUsageReported, true);
	assert.equal(r1.acpContextUsed, 9524);
	assert.equal(r1.cliContextWindow, 1048576);
	assert.deepEqual(r1.acpCost, { amount: 0.01, currency: "USD" });
	assert.equal(r1.usage.input, 9501);
	assert.equal(r1.usage.output, 23);
	assert.equal(r1.usage.reasoning, 21);
	assert.equal(r1.usage.totalTokens, 9524);

	// Prompt 2: duplicate identical usage_updates within one prompt + cachedReadTokens
	const s2 = {
		updates: [
			{ sessionUpdate: "usage_update", used: 9629, size: 1048576, cost: { amount: 0.03, currency: "USD" } },
			{ sessionUpdate: "usage_update", used: 9629, size: 1048576, cost: { amount: 0.03, currency: "USD" } },
		],
		response: {
			usage: { inputTokens: 2160, outputTokens: 25, cachedReadTokens: 7444, cachedWriteTokens: 0, thoughtTokens: 22, totalTokens: 9629 },
		},
		text: "p2",
	};
	const u2 = { role: "user" as const, content: `[usage-script:${JSON.stringify(s2)}]`, timestamp: 2 };
	const r2 = (await streamFn(model, normalizeContext({ systemPrompt: "Sys", messages: [u1, r1, u2], tools: [] }), { sessionId: sid }).result()) as AcpAssistantMessage;
	assert.equal(r2.acpUsageReported, true);
	assert.equal(r2.acpContextUsed, 9629);
	assert.deepEqual(r2.acpCost, { amount: 0.02, currency: "USD" });
	assert.equal(r2.usage.input, 2160);
	assert.equal(r2.usage.cacheRead, 7444);
	assert.equal(r2.usage.output, 25);
	assert.equal(r2.usage.reasoning, 22);
	assert.equal(r2.usage.totalTokens, 9629);

	// Prompt 3: duplicate cost snapshot across prompts -> delta 0
	const s3 = {
		updates: [{ sessionUpdate: "usage_update", used: 9650, size: 1048576, cost: { amount: 0.03, currency: "USD" } }],
		response: {
			usage: { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 0 },
		},
		text: "p3",
	};
	const u3 = { role: "user" as const, content: `[usage-script:${JSON.stringify(s3)}]`, timestamp: 3 };
	const r3 = (await streamFn(model, normalizeContext({ systemPrompt: "Sys", messages: [u1, r1, u2, r2, u3], tools: [] }), { sessionId: sid }).result()) as AcpAssistantMessage;
	assert.equal(r3.acpUsageReported, true);
	assert.equal(r3.usage.totalTokens, 0);
	assert.equal(r3.usage.reasoning, 0);
	assert.deepEqual(r3.acpCost, { amount: 0, currency: "USD" });

	// Prompt 4: currency change -> turn delta omitted, baseline updates to 0.01 EUR
	const s4 = {
		updates: [{ sessionUpdate: "usage_update", used: 9700, size: 1048576, cost: { amount: 0.01, currency: "EUR" } }],
		response: { usage: { inputTokens: 40, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 50 } },
		text: "p4",
	};
	const u4 = { role: "user" as const, content: `[usage-script:${JSON.stringify(s4)}]`, timestamp: 4 };
	const r4 = (await streamFn(model, normalizeContext({ systemPrompt: "Sys", messages: [u1, r1, u2, r2, u3, r3, u4], tools: [] }), { sessionId: sid }).result()) as AcpAssistantMessage;
	assert.equal(r4.acpCost, undefined);

	// Prompt 5: EUR continues from 0.01 -> 0.04 => delta 0.03 EUR
	const s5 = {
		updates: [{ sessionUpdate: "usage_update", used: 9750, size: 1048576, cost: { amount: 0.04, currency: "EUR" } }],
		response: { usage: { inputTokens: 40, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 50 } },
		text: "p5",
	};
	const u5 = { role: "user" as const, content: `[usage-script:${JSON.stringify(s5)}]`, timestamp: 5 };
	const r5 = (await streamFn(model, normalizeContext({ systemPrompt: "Sys", messages: [u1, r1, u2, r2, u3, r3, u4, r4, u5], tools: [] }), { sessionId: sid }).result()) as AcpAssistantMessage;
	assert.deepEqual(r5.acpCost, { amount: 0.03, currency: "EUR" });

	// Prompt 6: decrease in same currency (0.04 -> 0.01 EUR) -> turn delta omitted, baseline updates to 0.01 EUR
	const s6 = {
		updates: [{ sessionUpdate: "usage_update", used: 9800, size: 1048576, cost: { amount: 0.01, currency: "EUR" } }],
		response: { usage: { inputTokens: 40, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 50 } },
		text: "p6",
	};
	const u6 = { role: "user" as const, content: `[usage-script:${JSON.stringify(s6)}]`, timestamp: 6 };
	const r6 = (await streamFn(model, normalizeContext({ systemPrompt: "Sys", messages: [u1, r1, u2, r2, u3, r3, u4, r4, u5, r5, u6], tools: [] }), { sessionId: sid }).result()) as AcpAssistantMessage;
	assert.equal(r6.acpCost, undefined);

	// Prompt 7: EUR continues from 0.01 -> 0.025 => delta 0.015 EUR
	const s7 = {
		updates: [{ sessionUpdate: "usage_update", used: 9850, size: 1048576, cost: { amount: 0.025, currency: "EUR" } }],
		response: { usage: { inputTokens: 40, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 50 } },
		text: "p7",
	};
	const u7 = { role: "user" as const, content: `[usage-script:${JSON.stringify(s7)}]`, timestamp: 7 };
	const r7 = (await streamFn(model, normalizeContext({ systemPrompt: "Sys", messages: [u1, r1, u2, r2, u3, r3, u4, r4, u5, r5, u6, r6, u7], tools: [] }), { sessionId: sid }).result()) as AcpAssistantMessage;
	assert.deepEqual(r7.acpCost, { amount: 0.015, currency: "EUR" });

	const entries = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { type: string; method?: string });
	assert.equal(entries.filter((e) => e.type === "request" && e.method === "session/new").length, 1);
	assert.equal(entries.filter((e) => e.type === "request" && e.method === "session/prompt").length, 7);

	// Close session and open a fresh one: cumulative cost baseline must reset to 0
	findRun(`session:${sid}`)?.close();
	const sFresh = {
		updates: [{ sessionUpdate: "usage_update", used: 100, size: 1048576, cost: { amount: 0.005, currency: "USD" } }],
		response: { usage: { inputTokens: 90, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 100 } },
		text: "fresh",
	};
	const rFresh = (await streamFn(
		model,
		normalizeContext({ systemPrompt: "Sys", messages: [{ role: "user", content: `[usage-script:${JSON.stringify(sFresh)}]`, timestamp: 8 }], tools: [] }),
		{ sessionId: sid },
	).result()) as AcpAssistantMessage;
	assert.deepEqual(rFresh.acpCost, { amount: 0.005, currency: "USD" });
});

test("chat-handler persists TurnUsage (acpUsageReported, acpContext, reportedCost, reasoningTokens) and assistant metadata", async () => {
	const { model } = await setupFakeAntigravity();
	writeSettings({
		antigravity: { enabled: true, allowBackgroundUse: true },
		graph: { enabled: false },
	});

	const chat = chatStore.createChat("ACP Usage Chat Handler");
	chatStore.saveSettings(chat.id, { model: { provider: ANTIGRAVITY_PROVIDER, id: model.id } });

	const script = {
		startUpdates: [{ sessionUpdate: "usage_update", used: 0, size: 1048576 }],
		toolCalls: [
			{
				name: "lookup",
				arguments: { topic: "calculus" },
			},
		],
		updates: [
			{ sessionUpdate: "usage_update", used: 9524, size: 1048576, cost: { amount: 0.012, currency: "USD" } },
		],
		response: {
			usage: {
				inputTokens: 9501,
				outputTokens: 23,
				cachedReadTokens: 0,
				cachedWriteTokens: 0,
				thoughtTokens: 21,
				totalTokens: 9524,
			},
		},
		text: "Explained.",
	};

	const response = await handleChatRequest(
		new Request("http://synthetic.test/api/chat", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				chatId: chat.id,
				input: { type: "text", text: `[usage-script:${JSON.stringify(script)}]` },
			}),
		}),
		(opts) =>
			createTeacherAgent(undefined, {
				...opts,
				tools: {
					lookup: {
						name: "lookup",
						label: "Lookup",
						description: "Lookup topic",
						parameters: Type.Object({ topic: Type.String() }),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					},
				},
			}),
	);
	assert.equal(response.status, 200);
	const handle = runningTurn(chat.id);
	if (handle) {
		const reader = handle.subscribe().getReader();
		for (;;) {
			const next = await reader.read();
			if (next.done) break;
		}
	}

	const saved = chatStore.getChat(chat.id);
	assert.ok(saved);
	assert.equal(saved.turns?.length, 1);
	const turn = saved.turns![0]!;
	assert.equal(turn.acpUsageReported, true);
	assert.deepEqual(turn.acpContext, { used: 9524, size: 1048576 });
	assert.deepEqual(turn.reportedCost, { amount: 0.012, currency: "USD" });
	assert.equal(turn.steps.length, 2);
	assert.deepEqual(turn.steps[0], {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		cacheWrite1hTokens: 0,
		reasoningTokens: 0,
	});
	assert.deepEqual(turn.steps[1], {
		inputTokens: 9501,
		outputTokens: 23,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		cacheWrite1hTokens: 0,
		reasoningTokens: 21,
	});

	const assistants = saved.messages.filter((m) => m.role === "assistant");
	assert.equal(assistants.length, 2);
	assert.equal(assistants[0]!.acpContextUsed, 0);
	assert.equal(assistants[0]!.cliContextWindow, 1048576);
	assert.equal(assistants[0]!.acpUsageReported, undefined);
	assert.equal(assistants[1]!.acpContextUsed, 9524);
	assert.equal(assistants[1]!.cliContextWindow, 1048576);
	assert.equal(assistants[1]!.acpUsageReported, true);
	assert.deepEqual(assistants[1]!.acpCost, { amount: 0.012, currency: "USD" });

	const llm = toLlmMessages(saved.messages);
	for (const msg of llm) {
		const record = msg as unknown as Record<string, unknown>;
		assert.equal("cliContextWindow" in record, false);
		assert.equal("acpContextUsed" in record, false);
		assert.equal("acpUsageReported" in record, false);
		assert.equal("acpCost" in record, false);
	}
});

test("chat-handler preserves explicit zero acpContext.used, reportedCost.amount, and token counts in TurnUsage", async () => {
	const { model } = await setupFakeAntigravity();
	writeSettings({
		antigravity: { enabled: true, allowBackgroundUse: true },
		graph: { enabled: false },
	});

	const chat = chatStore.createChat("ACP Explicit Zero TurnUsage");
	chatStore.saveSettings(chat.id, { model: { provider: ANTIGRAVITY_PROVIDER, id: model.id } });

	const script = {
		updates: [{ sessionUpdate: "usage_update", used: 0, size: 1048576, cost: { amount: 0, currency: "USD" } }],
		response: {
			usage: {
				inputTokens: 0,
				outputTokens: 0,
				cachedReadTokens: 0,
				cachedWriteTokens: 0,
				thoughtTokens: 0,
				totalTokens: 0,
			},
		},
		text: "Zero usage reply.",
	};

	const response = await handleChatRequest(
		new Request("http://synthetic.test/api/chat", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				chatId: chat.id,
				input: { type: "text", text: `[usage-script:${JSON.stringify(script)}]` },
			}),
		}),
		(opts) => createTeacherAgent(undefined, { ...opts, tools: {} }),
	);
	assert.equal(response.status, 200);
	const handle = runningTurn(chat.id);
	if (handle) {
		const reader = handle.subscribe().getReader();
		for (;;) {
			const next = await reader.read();
			if (next.done) break;
		}
	}

	const saved = chatStore.getChat(chat.id);
	assert.ok(saved);
	assert.equal(saved.turns?.length, 1);
	const turn = saved.turns![0]!;
	assert.equal(turn.acpUsageReported, true);
	assert.deepEqual(turn.acpContext, { used: 0, size: 1048576 });
	assert.deepEqual(turn.reportedCost, { amount: 0, currency: "USD" });
	assert.deepEqual(turn.steps, [
		{
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			cacheWrite1hTokens: 0,
			reasoningTokens: 0,
		},
	]);
});
