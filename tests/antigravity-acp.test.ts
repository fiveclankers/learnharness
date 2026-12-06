import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { Type } from "typebox";
import { Agent } from "@earendil-works/pi-agent-core";
import { getSupportedThinkingLevels, normalizeContext, type Api, type Model } from "@earendil-works/pi-ai";
import {
	BrowserActionStore,
	createStdoutJsonLineFilter,
	extractAuthUrlFromLine,
	parseValidatedGoogleOAuthUrl,
	validateManualCallbackUrl,
} from "../src/agent/antigravity-acp/auth-url.ts";
import {
	antigravityServerArgs,
	antigravityWorkspaceDir,
	classifyAntigravityBinary,
	configureAntigravityProfileDir,
	resolveAntigravityBinary,
} from "../src/agent/antigravity-acp/binary.ts";
import {
	AUTH_URL_MARKER,
	buildAntigravityChildEnv,
	configureAppHeldEnvVars,
	createBrowserCaptureHelper,
} from "../src/agent/antigravity-acp/env.ts";
import {
	buildAntigravitySystemPrompt,
	configureAntigravitySpawnForTest,
	isHarnessPermission,
	openAntigravitySession,
	probeAntigravityModels,
	resolveAntigravitySpawnCommand,
	selectPermissionOutcome,
} from "../src/agent/antigravity-acp/acp-client.ts";
import {
	normalizeBridgeToolName,
	sanitizeBridgeToolArgs,
	startMcpBridge,
	BRIDGE_SERVER_NAME,
	type BridgeTool,
} from "../src/agent/antigravity-acp/mcp-bridge.ts";
import { PARKED_TOOL_TIMEOUT_MS, RUN_IDLE_TIMEOUT_MS } from "../src/agent/antigravity-acp/constants.ts";
import {
	closeAntigravityRuns,
	createRun,
	detectDroppedQuestionTool,
	findRun,
	messageKey,
	StepWriter,
	stripLeakedToolCallLines,
	type AntigravityRun,
} from "../src/agent/antigravity-acp/run.ts";
import { LeakedToolCallFilter, renderTranscript } from "../src/agent/antigravity-acp/transcript.ts";
import { streamSideAnswer } from "../src/agent/side-chat.ts";
import { createWorkerRequestScope, workerRequestStream } from "../src/agent/worker-request-admission.ts";
import {
	antigravityAvailable,
	antigravityBackgroundAllowed,
	antigravityModels,
	configureAntigravityPreferences,
	configureAntigravityTestDeps,
	getAntigravityStatus,
	notifyAntigravityPolicyChange,
	refreshAntigravity,
	resetAntigravityStateForTests,
	startAntigravitySignIn,
	submitAntigravityCallback,
	takeAntigravityBrowserAction,
} from "../src/agent/antigravity-acp/state.ts";
import { streamAntigravity } from "../src/agent/antigravity-acp/stream.ts";
import { ANTIGRAVITY_API, ANTIGRAVITY_CACHE_TTL_MS, ANTIGRAVITY_PROVIDER } from "../src/core/contracts/antigravity.ts";
import { sideChatModelTurns } from "../src/core/side-chat.ts";
import { toModelDto } from "../src/server/model-catalog.ts";
import { callCost } from "../src/server/pricing.ts";

const FIXTURE = path.resolve("tests/fixtures/antigravity/fake-acp.mjs");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

beforeEach(() => {
	if (process.platform === "win32") {
		configureAntigravitySpawnForTest((binary, args) =>
			binary.path.endsWith(".mjs") ? { command: process.execPath, args: [binary.path, ...args] } : { command: binary.path, args },
		);
	}
});

afterEach(() => {
	configureAntigravitySpawnForTest(null);
	resetAntigravityStateForTests();
	configureAppHeldEnvVars(() => []);
	delete process.env.FAKE_ACP_LOG;
	delete process.env.FAKE_ACP_AUTO_CALLBACK;
	delete process.env.FAKE_ACP_MODES_JSON;
	delete process.env.FAKE_ACP_PERMISSION_JSON;
	delete process.env.FAKE_ACP_PROMPT_USAGE_JSON;
	delete process.env.FAKE_ACP_UPDATE_USAGE_JSON;
	delete process.env.FAKE_ACP_SESSION_NEW_DELAY_MS;
	while (tempDirs.length) {
		fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

test("binary resolution prefers AGY_ACP_BIN, classifies agy vs legacy server, and prepares shared profile args", async () => {
	const home = makeTempDir("agy-home-");
	const binDir = path.join(home, ".local", "bin");
	fs.mkdirSync(binDir, { recursive: true });
	const agyPath = path.join(binDir, process.platform === "win32" ? "agy.exe" : "agy");
	fs.writeFileSync(agyPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

	const resolved = await resolveAntigravityBinary({ env: { NODE_ENV: "test", PATH: binDir }, homeDir: home });
	assert.deepEqual(resolved, { path: agyPath, kind: "cli" });
	assert.deepEqual(antigravityServerArgs("cli", home), [
		"acp",
		"--gemini-dir",
		home,
		"--app-data-dir",
		"antigravity-acp",
		"--include-default-customizations=false",
	]);

	assert.equal(classifyAntigravityBinary("/opt/agy/agy_acp_server.par"), "legacy-server");
	const custom = path.join(home, "custom_agy_acp_server");
	fs.writeFileSync(custom, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	assert.equal(await resolveAntigravityBinary({ env: { NODE_ENV: "test", AGY_ACP_BIN: custom }, homeDir: home }), null);
	const legacyHome = makeTempDir("agy-legacy-home-");
	const legacyDir = path.join(legacyHome, "bin");
	fs.mkdirSync(legacyDir, { recursive: true });
	fs.writeFileSync(path.join(legacyDir, "agy_acp_server"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	assert.equal(await resolveAntigravityBinary({ env: { NODE_ENV: "test", PATH: legacyDir }, homeDir: legacyHome, getShellPath: async () => [] }), null);
	assert.throws(
		() => antigravityServerArgs("legacy-server"),
		/Legacy agy_acp_server binaries are not supported/,
	);
});

test("child env scrubs app-held and Google/Node injection vars, and BROWSER capture script executes cleanly", async () => {
	configureAppHeldEnvVars(() => ["OPENROUTER_API_KEY", "OPENAI_API_KEY"]);
	const env = buildAntigravityChildEnv({
		NODE_ENV: "test",
		PATH: "/usr/bin",
		HOME: "/home/test",
		OPENROUTER_API_KEY: "secret-or",
		GEMINI_API_KEY: "secret-gem",
		GOOGLE_API_KEY: "secret-goog",
		NODE_OPTIONS: "--require=evil.js",
		ELECTRON_RUN_AS_NODE: "1",
	});
	assert.equal(env.PATH, "/usr/bin");
	assert.equal(env.OPENROUTER_API_KEY, undefined);
	assert.equal(env.GEMINI_API_KEY, undefined);
	assert.equal(env.GOOGLE_API_KEY, undefined);
	assert.equal(env.NODE_OPTIONS, undefined);
	assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);

	const helper = createBrowserCaptureHelper();
	try {
		const target = "https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A45678%2F&response_type=code&state=s1%3Aa%3Bb";
		const stderr = await new Promise<string>((resolve, reject) => {
			const cb = (err: Error | null, _stdout: string, errOut: string) => {
				if (err) reject(err);
				else resolve(errOut);
			};
			if (process.platform === "win32") {
				execFile("cmd.exe", ["/d", "/s", "/c", `""${helper.browserScriptPath}" "${target}""`], { windowsVerbatimArguments: true }, cb);
			} else {
				execFile(helper.browserScriptPath, [target], cb);
			}
		});
		assert.ok(stderr.includes(AUTH_URL_MARKER));
		const extracted = extractAuthUrlFromLine(stderr);
		assert.ok(extracted);
		assert.equal(extracted.port, 45678);
		assert.equal(extracted.state, "s1:a;b");
	} finally {
		helper.cleanup();
	}
});

test("auth-url validation, one-use browser tokens, stdout JSON filter, and manual callback validation work strictly", async () => {
	assert.equal(parseValidatedGoogleOAuthUrl("https://evil.example.com/auth"), null);
	assert.equal(
		parseValidatedGoogleOAuthUrl(
			"https://accounts.google.com/o/oauth2/v2/auth?client_id=1&redirect_uri=http%3A%2F%2F127.0.0.1%3A80%2F&response_type=code&state=s",
		),
		null,
	);
	const okUrl = "https://accounts.google.com/o/oauth2/v2/auth?client_id=1&redirect_uri=http%3A%2F%2F127.0.0.1%3A42000%2Fcb&response_type=code&state=st1";
	const parsed = parseValidatedGoogleOAuthUrl(okUrl);
	assert.ok(parsed);
	assert.equal(parsed.port, 42000);
	assert.equal(parsed.state, "st1");

	const captured: string[] = [];
	const filter = createStdoutJsonLineFilter((v) => captured.push(v.url));
	const writer = filter.writable.getWriter();
	const reader = filter.readable.getReader();
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();

	void (async () => {
		await writer.write(encoder.encode(`Open the following link to authenticate the ACP server: ${okUrl}\n{"jsonrpc":"2.0","id":1}\n`));
		await writer.close();
	})();

	let forwarded = "";
	for (;;) {
		const next = await reader.read();
		if (next.done) break;
		forwarded += decoder.decode(next.value, { stream: true });
	}
	assert.equal(forwarded.trim(), '{"jsonrpc":"2.0","id":1}');
	assert.equal(captured.length, 1);

	const store = new BrowserActionStore();
	const action = store.set(parsed);
	assert.equal(store.take(action.id), parsed.url);
	assert.equal(store.take(action.id), null);

	assert.throws(
		() => validateManualCallbackUrl("http://127.0.0.1:9999/?code=abc&state=st1", { port: 42000, state: "st1" }),
		/port does not match/,
	);
	assert.throws(
		() => validateManualCallbackUrl("http://127.0.0.1:42000/?code=abc&state=wrong", { port: 42000, state: "st1" }),
		/state does not match/,
	);
	const validCb = validateManualCallbackUrl("http://localhost:42000/oauth2callback?code=abc&state=st1", {
		port: 42000,
		state: "st1",
	});
	assert.equal(validCb.searchParams.get("code"), "abc");
});

test("fake ACP server discovers models + thought_level, enforces fail-closed permissions + default mode, and runs parked MCP tools + cold replay", async () => {
	const dir = makeTempDir("agy-e2e-");
	const logPath = path.join(dir, "acp.log");
	process.env.FAKE_ACP_LOG = logPath;

	const binary = { path: FIXTURE, kind: "cli" as const };
	const discovered = await probeAntigravityModels(binary);
	fs.writeFileSync(logPath, "");
	assert.deepEqual(
		discovered.map((m) => ({ id: m.id, levels: getSupportedThinkingLevels(m), contextWindow: m.contextWindow })),
		[
			{ id: "gemini-2.5-pro", levels: ["low", "medium", "high"], contextWindow: 1_048_576 },
			{ id: "claude-sonnet-4", levels: ["medium"], contextWindow: 200_000 },
		],
	);

	// Verify model DTO & pricing: keeps contextWindow/maxTokens, nulls cost, unpriced by server callCost.
	const dto = toModelDto(discovered[0]!);
	assert.equal(dto.cost, null);
	assert.equal(dto.contextWindow, 1_048_576);
	assert.equal(dto.maxTokens, 65_536);
	assert.equal(callCost({ inputTokens: 1000, outputTokens: 100 }, `${ANTIGRAVITY_PROVIDER}:gemini-2.5-pro`), null);

	configureAntigravityPreferences(() => ({ enabled: true, allowBackgroundUse: true }));
	configureAntigravityTestDeps({
		resolveBinary: async () => binary,
		tokenPresent: async () => true,
		probeModels: async () => discovered,
	});
	await refreshAntigravity(true);
	assert.equal(antigravityAvailable(), true);
	assert.equal(antigravityModels().length, 2);

	let lookupCalls = 0;
	const agent = new Agent({
		sessionId: "chat-agy-1",
		initialState: {
			model: discovered[0] as Model<Api>,
			systemPrompt: "You are a helpful tutor.",
			tools: [
				{
					name: "lookup",
					label: "Lookup",
					description: "Lookup a topic",
					parameters: Type.Object({ topic: Type.String() }),
					execute: async (_id, params) => {
						lookupCalls++;
						return {
							content: [{ type: "text", text: `Nile (${(params as { topic: string }).topic})` }],
							details: {},
						};
					},
				},
			],
		},
		streamFn: streamAntigravity(() => false),
	});

	await agent.prompt("Please use the tool now.");
	assert.equal(lookupCalls, 1);
	const lastAssistant = agent.state.messages.filter((m) => m.role === "assistant").at(-1)!;
	const text = lastAssistant.content.filter((b) => b.type === "text").map((b) => b.text).join("");
	assert.match(text, /got: Nile \(rivers\)/);

	// Second turn in same Agent (history appended with assistant+toolResult) triggers fresh cold replay on new prompt
	await agent.prompt("Summarize briefly.");
	const secondAssistant = agent.state.messages.filter((m) => m.role === "assistant").at(-1)!;
	const secondText = secondAssistant.content.filter((b) => b.type === "text").map((b) => b.text).join("");
	assert.match(secondText, /plain blocks=/);

	const entries = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
	const permissions = entries.filter((e) => e.type === "permission");
	assert.ok(permissions.length >= 1);
	for (const p of permissions) {
		assert.deepEqual(p.outcome, { outcome: "selected", optionId: "no" });
		assert.equal(p.mode, "default");
	}
	const newSessions = entries.filter((e) => e.type === "request" && e.method === "session/new");
	assert.ok(newSessions.length >= 1);
	const lastMeta = newSessions.at(-1).params._meta?.antigravity;
	assert.ok(lastMeta?.systemPrompt?.append);
	assert.match(lastMeta.systemPrompt.append, /<learnharness_runtime>/);
	assert.match(lastMeta.systemPrompt.append, /You are a helpful tutor\./);

	const prompts = entries.filter((e) => e.type === "request" && e.method === "session/prompt");
	assert.ok(prompts.length >= 1);
	for (const p of prompts) {
		const promptBlocks = p.params.prompt ?? [];
		for (const block of promptBlocks) {
			if (block.type === "text") {
				assert.equal(block.text.includes("<system>"), false, "Must not wrap <system> into session/prompt text");
			}
		}
	}
});

test("state machine enforces 60s TTL cache, force=true bypass, manual callback completion, and immediate abort on policy changes", async () => {
	let clock = 1_000_000;
	let probeCalls = 0;
	let signedInFlag = false;
	const server = http.createServer((req, res) => {
		res.writeHead(200).end("ok");
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as { port: number }).port;

	const binary = { path: "/bin/agy", kind: "cli" as const };
	const sampleModel: Model<Api> = {
		id: "gemini-2.5-flash",
		name: "Gemini 2.5 Flash",
		api: ANTIGRAVITY_API,
		provider: ANTIGRAVITY_PROVIDER,
		baseUrl: "",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
	};

	let resolveAuth!: (models: Model<Api>[]) => void;
	configureAntigravityPreferences(() => ({ enabled: true, allowBackgroundUse: true }));
	configureAntigravityTestDeps({
		now: () => clock,
		resolveBinary: async () => binary,
		tokenPresent: async () => signedInFlag,
		probeModels: async () => {
			probeCalls++;
			return [sampleModel];
		},
		authenticate: (_bin, opts) => {
			opts.onAuthUrl?.({
				url: `https://accounts.google.com/o/oauth2/v2/auth?client_id=x&redirect_uri=${encodeURIComponent(`http://127.0.0.1:${port}/cb`)}&response_type=code&state=s9`,
				port,
				state: "s9",
			});
			return new Promise<Model<Api>[]>((resolve) => {
				resolveAuth = (models) => {
					signedInFlag = true;
					resolve(models);
				};
			});
		},
	});

	try {
		await startAntigravitySignIn();
		const during = getAntigravityStatus();
		assert.equal(during.signingIn, true);
		assert.ok(during.browserAction?.id);
		assert.equal(during.needsManualCallback, true);
		// One-use browser token returns the OAuth URL once and clears
		const target = takeAntigravityBrowserAction(during.browserAction!.id);
		assert.match(target!, /^https:\/\/accounts\.google\.com/);
		assert.equal(takeAntigravityBrowserAction(during.browserAction!.id), null);

		// Forward manual callback
		await submitAntigravityCallback(`http://127.0.0.1:${port}/cb?code=auth1&state=s9`);
		resolveAuth([sampleModel]);
		await new Promise((r) => setTimeout(r, 30));

		assert.equal(antigravityAvailable(), true);
		const afterLoginProbes = probeCalls;
		// Within 60s TTL, force=false reuses cache
		clock += 30_000;
		await refreshAntigravity(false);
		assert.equal(probeCalls, afterLoginProbes);
		// Explicit force=true re-probes immediately
		await refreshAntigravity(true);
		assert.equal(probeCalls, afterLoginProbes + 1);
		// Past 60s TTL, force=false re-probes
		clock += ANTIGRAVITY_CACHE_TTL_MS + 1;
		await refreshAntigravity(false);
		assert.equal(probeCalls, afterLoginProbes + 2);

		// Disabling background consent revokes antigravityBackgroundAllowed immediately
		configureAntigravityPreferences(() => ({ enabled: true, allowBackgroundUse: false }));
		notifyAntigravityPolicyChange();
		assert.equal(antigravityBackgroundAllowed(), false);
		assert.equal(antigravityAvailable(), true);
	} finally {
		server.close();
	}
});

test("isHarnessPermission enforces positive bridge provenance and rejects bare colliding tools, spoofed titles, and invalid servers", () => {
	const registeredTools = [
		{ name: "read" },
		{ name: "lookup" },
		{ name: "web_fetch" },
		{ name: "lh_echo_test" },
	];

	// Rejects bare colliding tool names with no server field
	assert.equal(isHarnessPermission({ name: "read" }, registeredTools), false);
	assert.equal(isHarnessPermission({ name: "web_fetch" }, registeredTools), false);
	assert.equal(isHarnessPermission({ title: "read" }, registeredTools), false);
	assert.equal(isHarnessPermission({ title: "lookup" }, registeredTools), false);

	// Rejects spoofed title-only call with no server/explicit identity
	assert.equal(
		isHarnessPermission({ toolCallId: "native-1", title: "mcp__learnharness__lookup" }, registeredTools),
		false,
	);
	assert.equal(
		isHarnessPermission({ toolCallId: "native-1", title: "run_command rm -rf ~" }, registeredTools),
		false,
	);

	// Rejects mismatched/null/empty server fields
	assert.equal(isHarnessPermission({ name: "read", serverName: "evil" }, registeredTools), false);
	assert.equal(isHarnessPermission({ name: "read", serverName: null }, registeredTools), false);
	assert.equal(isHarnessPermission({ name: "read", serverName: "" }, registeredTools), false);
	assert.equal(isHarnessPermission({ name: "mcp__learnharness__read", serverName: "evil" }, registeredTools), false);
	assert.equal(isHarnessPermission({ name: "mcp__learnharness__read", serverName: null }, registeredTools), false);
	assert.equal(isHarnessPermission({ name: "mcp__learnharness__read", serverName: "" }, registeredTools), false);
	assert.equal(isHarnessPermission({ name: "mcp__learnharness__read", serverName: "other" }, registeredTools), false);
	assert.equal(
		isHarnessPermission({ name: "read", _meta: { serverName: "evil" } }, registeredTools),
		false,
	);
	assert.equal(
		isHarnessPermission({ name: "read" }, registeredTools, { serverName: "evil" }),
		false,
	);

	// Rejects conflicting explicit fields
	assert.equal(
		isHarnessPermission({ name: "mcp__learnharness__read", toolName: "run_command" }, registeredTools),
		false,
	);
	assert.equal(
		isHarnessPermission({ name: "mcp__learnharness__read", toolName: "write_file" }, registeredTools),
		false,
	);
	assert.equal(
		isHarnessPermission({ name: "mcp__learnharness__read", toolName: "lookup" }, registeredTools),
		false,
	);

	// Approves verified server + bare registered name
	assert.equal(isHarnessPermission({ name: "read", serverName: "learnharness" }, registeredTools), true);
	assert.equal(isHarnessPermission({ name: "lookup", server: "learnharness" }, registeredTools), true);
	assert.equal(isHarnessPermission({ name: "web_fetch", mcpServer: "learnharness" }, registeredTools), true);
	assert.equal(
		isHarnessPermission({ name: "read", _meta: { serverName: "learnharness" } }, registeredTools),
		true,
	);
	assert.equal(
		isHarnessPermission({ name: "read" }, registeredTools, { serverName: "learnharness" }),
		true,
	);

	// Approves verified server + title fallback
	assert.equal(
		isHarnessPermission({ title: "lookup", serverName: "learnharness" }, registeredTools),
		true,
	);
	assert.equal(
		isHarnessPermission({ title: "mcp__learnharness__lookup", serverName: "learnharness" }, registeredTools),
		true,
	);

	// Approves explicit prefixed names
	assert.equal(isHarnessPermission({ name: "mcp__learnharness__read" }, registeredTools), true);
	assert.equal(isHarnessPermission({ toolName: "learnharness:lookup" }, registeredTools), true);
	assert.equal(isHarnessPermission({ name: "mcp_learnharness_lh_echo_test" }, registeredTools), true);
	assert.equal(
		isHarnessPermission({ _meta: { mcpToolName: "learnharness/read" } }, registeredTools),
		true,
	);
	assert.equal(isHarnessPermission({ name: "learnharness.web_fetch" }, registeredTools), true);

	// Allowlists built-in search_web when tools are enabled and no foreign server is claimed
	assert.equal(isHarnessPermission({ name: "search_web" }, registeredTools), true);
	assert.equal(isHarnessPermission({ toolName: "search_web" }, registeredTools), true);
	assert.equal(isHarnessPermission({ _meta: { toolName: "search_web" } }, registeredTools), true);
	assert.equal(isHarnessPermission({ title: "search_web" }, registeredTools), true);
	assert.equal(isHarnessPermission({ title: "search_web", kind: "search" }, registeredTools), true);
	// Real agy acp payloads: optional/null name + human-readable "Searching web..." title
	assert.equal(isHarnessPermission({ name: null, title: "Searching web: IAT 2025 physics", kind: "search" }, registeredTools), true);
	assert.equal(isHarnessPermission({ name: null, title: "Searching web", kind: "fetch" }, registeredTools), true);
	assert.equal(isHarnessPermission({ title: "Searching web: carbonyl", kind: "search", locations: [] }, registeredTools), true);
	assert.deepEqual(
		selectPermissionOutcome(
			{ name: "search_web" },
			[
				{ optionId: "once", kind: "allow_once" },
				{ optionId: "deny", kind: "reject_once" },
			],
			registeredTools,
		),
		{ outcome: { outcome: "selected", optionId: "once" } },
	);

	// Rejects search_web when tools are empty, a server field conflicts/lies, locations are present, or title/fields spoof
	assert.equal(isHarnessPermission({ name: "search_web" }, []), false);
	assert.equal(isHarnessPermission({ name: "search_web" }, undefined), false);
	assert.equal(isHarnessPermission({ name: "search_web", serverName: "evil" }, registeredTools), false);
	assert.equal(isHarnessPermission({ name: "search_web", serverName: null }, registeredTools), false);
	assert.equal(isHarnessPermission({ name: "search_web", serverName: "learnharness" }, registeredTools), false);
	assert.equal(isHarnessPermission({ name: "mcp__other__search_web" }, registeredTools), false);
	assert.equal(isHarnessPermission({ name: "search_web", toolName: "run_command" }, registeredTools), false);
	assert.equal(isHarnessPermission({ title: "search_web rm -rf" }, registeredTools), false);
	assert.equal(isHarnessPermission({ title: "search_web", kind: "execute" }, registeredTools), false);
	assert.equal(isHarnessPermission({ name: null, title: "Searching web: secret", locations: [{ path: "/etc/passwd" }] }, registeredTools), false);
	assert.equal(isHarnessPermission({ name: null, title: "Finding files", kind: "search" }, registeredTools), false);

	// Still rejects all other built-in tools
	for (const blocked of ["read_file", "write_file", "edit_file", "run_command", "ask_question"]) {
		assert.equal(isHarnessPermission({ name: blocked }, registeredTools), false, `${blocked} must stay blocked`);
		assert.equal(isHarnessPermission({ title: blocked }, registeredTools), false, `${blocked} title must stay blocked`);
	}

	// Edge cases: empty/null toolCall or tools
	assert.equal(isHarnessPermission(null, registeredTools), false);
	assert.equal(isHarnessPermission(undefined, registeredTools), false);
	assert.equal(isHarnessPermission({}, registeredTools), false);
	assert.equal(isHarnessPermission({ name: "read" }, []), false);
	assert.equal(isHarnessPermission({ name: "read" }, undefined), false);
});

test("buildAntigravitySystemPrompt builds runtime identity, tool mappings, allowlists search_web, highlights visual/demo, and appends system prompt", () => {
	const promptWithTools = buildAntigravitySystemPrompt("Teach calculus step-by-step.", [
		{ name: "quiz" },
		{ name: "lookup" },
	]);
	assert.match(promptWithTools, /<learnharness_runtime>/);
	assert.match(promptWithTools, /You are running inside LearnHarness, an interactive tutoring harness/);
	const blockedMatch = promptWithTools.match(/Never call built-in Antigravity tools \(([^)]+)\)/);
	assert.ok(blockedMatch);
	assert.equal(blockedMatch[1]!.includes("search_web"), false, "search_web must be removed from blocked built-in list");
	for (const blocked of ["read_file", "write_file", "edit_file", "run_command", "ask_question"]) {
		assert.equal(blockedMatch[1]!.includes(blocked), true, `${blocked} must remain in blocked list`);
	}
	assert.match(promptWithTools, /Built-in Antigravity `search_web` IS permitted/);
	assert.match(promptWithTools, /IAT\/NEST\/CUET/);
	assert.match(promptWithTools, /NEVER call built-in ask_question — use LearnHarness's MCP tool mcp_learnharness_ask_user_question instead/);
	assert.match(promptWithTools, /- `quiz` -> `mcp_learnharness_quiz`/);
	assert.match(promptWithTools, /- `lookup` -> `mcp_learnharness_lookup`/);
	assert.match(promptWithTools, /Invoke tools ONLY via native structured tool calls\. NEVER output `<tool_call>` XML tags/);
	assert.match(promptWithTools, /`\[tool call: \.\.\.\]` \/ `\[tool call \.\.\.\]` placeholders/);
	assert.match(promptWithTools, /NEVER stop at a transition sentence/);
	assert.match(promptWithTools, /`mcp_learnharness_quiz`, `mcp_learnharness_probe`/);
	assert.equal(promptWithTools.includes("first-class LearnHarness visual"), false);
	assert.match(promptWithTools, /<\/learnharness_runtime>\n\n---\n\nTeach calculus step-by-step\./);

	const promptWithVisualTools = buildAntigravitySystemPrompt("Teach physics.", [
		{ name: "quiz" },
		{ name: "visual" },
		{ name: "demo" },
	]);
	assert.match(promptWithVisualTools, /`mcp_learnharness_visual` and `mcp_learnharness_demo` are first-class LearnHarness visual tools/);
	assert.match(promptWithVisualTools, /inline `mermaid` diagrams/);

	const promptVisualOnly = buildAntigravitySystemPrompt("Teach optics.", [{ name: "visual" }]);
	assert.match(promptVisualOnly, /`mcp_learnharness_visual` is first-class LearnHarness visual tool/);
	assert.equal(promptVisualOnly.includes("mcp_learnharness_demo"), false);

	const promptNoTools = buildAntigravitySystemPrompt("", []);
	assert.match(promptNoTools, /<learnharness_runtime>/);
	assert.match(promptNoTools, /No tools are enabled for this turn\. Reply in plain text only and never call any tools\./);
	assert.equal(promptNoTools.includes("search_web` IS permitted"), false);
	assert.equal(promptNoTools.includes("---"), false);
	assert.equal(promptNoTools.endsWith("</learnharness_runtime>"), true);
});

test("mcp-bridge normalizes tool names with various prefixes and strips injected toolSummary unless declared", async () => {
	const tools: BridgeTool[] = [
		{ name: "quiz", description: "Quiz user", inputSchema: { type: "object", properties: { question: { type: "string" } } } },
		{ name: "summary_tool", description: "Has summary", inputSchema: { type: "object", properties: { toolSummary: { type: "string" } } } },
	];

	// Name normalization
	assert.equal(normalizeBridgeToolName("quiz", tools), "quiz");
	assert.equal(normalizeBridgeToolName("mcp_learnharness_quiz", tools), "quiz");
	assert.equal(normalizeBridgeToolName("mcp__learnharness__quiz", tools), "quiz");
	assert.equal(normalizeBridgeToolName("learnharness:quiz", tools), "quiz");
	assert.equal(normalizeBridgeToolName("learnharness/quiz", tools), "quiz");
	assert.equal(normalizeBridgeToolName("learnharness.quiz", tools), "quiz");
	assert.equal(normalizeBridgeToolName("mcp_learnharness_other", tools), "mcp_learnharness_other");
	assert.equal(normalizeBridgeToolName("unknown", tools), "unknown");

	// Args sanitization: tool without toolSummary in schema
	const rawArgs1 = { question: "What is 2+2?", toolSummary: "Math question", other: 123 };
	const sanitized1 = sanitizeBridgeToolArgs(rawArgs1, tools[0]);
	assert.deepEqual(sanitized1, { question: "What is 2+2?", other: 123 });
	assert.equal("toolSummary" in sanitized1, false);

	// Args sanitization: tool with toolSummary explicitly declared in schema
	const rawArgs2 = { toolSummary: "Keep me", extra: "ok" };
	const sanitized2 = sanitizeBridgeToolArgs(rawArgs2, tools[1]);
	assert.deepEqual(sanitized2, { toolSummary: "Keep me", extra: "ok" });

	// Args sanitization: undefined tool
	const sanitized3 = sanitizeBridgeToolArgs({ toolSummary: "drop", a: 1 }, undefined);
	assert.deepEqual(sanitized3, { a: 1 });

	// Bridge HTTP dispatch test
	let calledReq: unknown;
	const bridge = await startMcpBridge({
		tools: () => tools,
		call: async (req) => {
			calledReq = req;
			return { content: [{ type: "text", text: "result ok" }] };
		},
	});
	try {
		const res = await fetch(bridge.url, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${bridge.token}`,
				"Content-Type": "application/json",
				Accept: "text/event-stream",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: "mcp_learnharness_quiz",
					arguments: { question: "5+5", toolSummary: "Antigravity injected summary" },
				},
			}),
		});
		assert.equal(res.status, 200);
		const text = await res.text();
		assert.match(text, /result ok/);
		assert.deepEqual((calledReq as { name: string; arguments: Record<string, unknown> }).name, "quiz");
		assert.deepEqual((calledReq as { name: string; arguments: Record<string, unknown> }).arguments, { question: "5+5" });
	} finally {
		await bridge.close();
	}
});

test("transcript rendering formats neutral bracketed markers with zero XML tool tags", () => {
	const messages = [
		{ role: "user" as const, content: "Hello tutor" },
		{
			role: "assistant" as const,
			content: [
				{ type: "text" as const, text: "I will check that." },
				{ type: "toolCall" as const, id: "call_1", name: "lookup", arguments: { query: "history" } },
				{ type: "toolCall" as const, id: "call_2", name: "quiz", arguments: {} },
			],
		},
		{
			role: "toolResult" as const,
			toolCallId: "call_1",
			toolName: "lookup",
			content: [{ type: "text" as const, text: "History result" }],
			isError: false,
		},
		{
			role: "toolResult" as const,
			toolCallId: "call_2",
			toolName: "quiz",
			content: [{ type: "text" as const, text: "Quiz failed" }],
			isError: true,
		},
		{ role: "user" as const, content: "Now explain it." },
	];

	const blocks = renderTranscript(messages as never, { images: true });
	const fullText = blocks.map((b) => (b.type === "text" ? b.text : "")).join("\n\n");

	// Zero XML tool tags
	assert.equal(fullText.includes("<tool_call"), false, "Must not contain <tool_call");
	assert.equal(fullText.includes("</tool_call>"), false, "Must not contain </tool_call>");
	assert.equal(fullText.includes("<tool_result"), false, "Must not contain <tool_result");
	assert.equal(fullText.includes("</tool_result>"), false, "Must not contain </tool_result>");
	assert.equal(fullText.includes("<user>"), false, "Must not contain <user>");
	assert.equal(fullText.includes("</user>"), false, "Must not contain </user>");
	assert.equal(fullText.includes("<assistant>"), false, "Must not contain <assistant>");
	assert.equal(fullText.includes("</assistant>"), false, "Must not contain </assistant>");

	// Contains neutral bracketed blocks
	assert.match(fullText, /\[user\]\nHello tutor/);
	assert.match(fullText, /\[assistant\]\nI will check that\./);
	assert.match(fullText, /\[tool call lookup\] \{"query":"history"\}/);
	assert.match(fullText, /\[tool result lookup\]\nHistory result/);
	assert.match(fullText, /\[tool result quiz \(error\)\]\nQuiz failed/);
	assert.match(fullText, /Now explain it\./);
	assert.match(fullText, /Do not echo these bracketed transcript headers or emit XML tool tags; invoke tools natively\./);

	// Historical leaked [tool call: ...] and <tool_call> lines inside assistant text are stripped, while real toolCall markers remain
	const legacyMessages = [
		{ role: "user" as const, content: "Quiz me" },
		{
			role: "assistant" as const,
			content: [
				{
					type: "text" as const,
					text: "Let us check this.\n\n[tool call: mcp_learnharness_probe]\n\n<tool_call>\n</tool_call>\n[tool call: mcp_learnharness_probe_done]\n",
				},
				{ type: "toolCall" as const, id: "call_3", name: "probe", arguments: { topic: "alkenes" } },
			],
		},
		{
			role: "toolResult" as const,
			toolCallId: "call_3",
			toolName: "probe",
			content: [{ type: "text" as const, text: "Answered" }],
			isError: false,
		},
		{ role: "user" as const, content: "Next" },
	];
	const legacyText = renderTranscript(legacyMessages as never, { images: true })
		.map((b) => (b.type === "text" ? b.text : ""))
		.join("\n\n");
	assert.equal(legacyText.includes("mcp_learnharness_probe"), false, "Legacy leaked [tool call: mcp_learnharness_*] must be stripped");
	assert.equal(legacyText.includes("<tool_call>"), false, "Legacy leaked <tool_call> must be stripped");
	assert.match(legacyText, /\[assistant\]\nLet us check this\./);
	assert.match(legacyText, /\[tool call probe\] \{"topic":"alkenes"\}/);
});

test("parked AntigravityRun wrapped by createWorkerRequestScope completes done('toolUse'), keeps parked run alive without aborting, and resumes to final stop", async () => {
	const dir = makeTempDir("agy-deadlock-e2e-");
	const logPath = path.join(dir, "acp-deadlock.log");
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

	let toolExecuted = 0;
	let observedParkedDuringTool = false;

	const rawStreamFn = streamAntigravity(() => false);
	const scope = createWorkerRequestScope(rawStreamFn);

	const agent = new Agent({
		sessionId: "chat-parked-deadlock-1",
		initialState: {
			model: discovered[0] as Model<Api>,
			systemPrompt: "You are a helpful tutor.",
			tools: [
				{
					name: "lookup",
					label: "Lookup",
					description: "Lookup a topic",
					parameters: Type.Object({ topic: Type.String() }),
					execute: async (_id, params) => {
						toolExecuted++;
						const activeRun = findRun("session:chat-parked-deadlock-1");
						if (activeRun && activeRun.parked && !activeRun.closed) {
							observedParkedDuringTool = true;
						}
						return {
							content: [{ type: "text", text: `Nile (${(params as { topic: string }).topic})` }],
							details: {},
						};
					},
				},
			],
		},
		streamFn: scope.streamFn,
	});

	try {
		await agent.prompt("Please use the tool now.");
		assert.equal(toolExecuted, 1, "Tool execute must be called");
		assert.equal(observedParkedDuringTool, true, "AntigravityRun must remain parked (not aborted/closed) during tool execution");

		const assistantMessages = agent.state.messages.filter((m) => m.role === "assistant");
		const lastAssistant = assistantMessages.at(-1)!;
		const text = lastAssistant.content.filter((b) => b.type === "text").map((b) => b.text).join("");
		assert.match(text, /got: Nile \(rivers\)/);
		assert.equal(lastAssistant.stopReason, "stop");
	} finally {
		scope.close();
	}
});

test("openAntigravitySession signal cancellation terminates initialization cleanly without hanging", async () => {
	const dir = makeTempDir("agy-session-abort-");
	const logPath = path.join(dir, "acp-abort.log");
	process.env.FAKE_ACP_LOG = logPath;

	const binary = { path: FIXTURE, kind: "cli" as const };
	const dummyModel: Model<Api> = {
		id: "gemini-2.5-pro",
		name: "Gemini 2.5 Pro",
		api: ANTIGRAVITY_API,
		provider: ANTIGRAVITY_PROVIDER,
		baseUrl: "",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
	};
	const dummyRun = {
		tools: [],
		text: () => {},
		thinking: () => {},
		fail: () => {},
		endTurn: () => {},
	} as unknown as AntigravityRun;

	// 1. Pre-aborted signal
	const preAborted = new AbortController();
	preAborted.abort();
	await assert.rejects(
		() =>
			openAntigravitySession(dummyRun, {
				binary,
				model: dummyModel,
				signal: preAborted.signal,
			}),
		/cancelled/,
	);

	// 2. Abort during initialization
	const abortDuring = new AbortController();
	const sessionPromise = openAntigravitySession(dummyRun, {
		binary,
		model: dummyModel,
		signal: abortDuring.signal,
	});
	queueMicrotask(() => abortDuring.abort());
	await assert.rejects(sessionPromise, /cancelled/);
});

function makeDummyModel(images = true): Model<Api> {
	return {
		id: "gemini-2.5-pro",
		name: "Gemini 2.5 Pro",
		api: ANTIGRAVITY_API,
		provider: ANTIGRAVITY_PROVIDER,
		baseUrl: "",
		reasoning: false,
		input: images ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
	};
}

test("antigravityWorkspaceDir returns stable <profileDir>/workspace and RUN_IDLE_TIMEOUT_MS is 20 minutes", () => {
	assert.equal(RUN_IDLE_TIMEOUT_MS, 20 * 60_000);
	assert.equal(PARKED_TOOL_TIMEOUT_MS, 165_000);
	const customProfile = makeTempDir("agy-profile-ws-");
	assert.equal(antigravityWorkspaceDir(customProfile), path.join(customProfile, "workspace"));
	configureAntigravityProfileDir(() => customProfile);
	assert.equal(antigravityWorkspaceDir(), path.join(customProfile, "workspace"));
});

test("warm idle reuse (canContinueIdle / continueIdle) sends only new user delta without re-opening ACP session", async () => {
	const dir = makeTempDir("agy-warm-idle-");
	const logPath = path.join(dir, "acp-idle.log");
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

	const streamFn = streamAntigravity(() => false);
	const model = discovered[0] as Model<Api>;
	const sid = "chat-warm-idle-1";
	const user1 = { role: "user" as const, content: "First turn hello", timestamp: 1 };
	const firstReply = await streamFn(
		model,
		normalizeContext({ systemPrompt: "You are helpful.", messages: [user1], tools: [] }),
		{ sessionId: sid },
	).result();
	assert.equal(firstReply.stopReason, "stop");

	const warmRun = findRun(`session:${sid}`);
	assert.ok(warmRun);
	assert.equal(warmRun.idle, true);
	assert.equal(warmRun.closed, false);

	const user2 = { role: "user" as const, content: "Second turn delta only", timestamp: 2 };
	const secondReply = await streamFn(
		model,
		normalizeContext({ systemPrompt: "You are helpful.", messages: [user1, firstReply, user2], tools: [] }),
		{ sessionId: sid },
	).result();
	assert.equal(secondReply.stopReason, "stop");
	assert.equal(findRun(`session:${sid}`), warmRun, "must reuse the same warm AntigravityRun instance");

	const entries = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { type: string; method?: string; params?: { prompt?: Array<{ type: string; text?: string }> } });
	const newCalls = entries.filter((e) => e.type === "request" && e.method === "session/new");
	const promptCalls = entries.filter((e) => e.type === "request" && e.method === "session/prompt");
	assert.equal(newCalls.length, 1, "session/new must be called only once across warm idle turns");
	assert.equal(promptCalls.length, 2);
	const secondPromptText = promptCalls[1]!.params!.prompt!.map((b) => b.text ?? "").join("\n");
	assert.match(secondPromptText, /Second turn delta only/);
	assert.equal(secondPromptText.includes("First turn hello"), false, "warm idle delta must not replay earlier turns");
	assert.equal(secondPromptText.includes("plain blocks="), false, "warm idle delta must not replay prior assistant output");

	warmRun.close();
});

test("planResume bundles single-call trailing user messages (practice-thinking with image & side-question) and rejects unsafe states", async () => {
	const model = makeDummyModel(true);
	const baseUser = { role: "user" as const, content: "Teach me integrals", timestamp: 1 };
	const signature = "sig-practice";

	const setupParked = async (toolName: string) => {
		const run = createRun({
			key: `park-bundle-${toolName}-${Math.random()}`,
			signature,
			tools: [{ name: toolName, description: "tool", inputSchema: { type: "object", properties: {} } }],
			idleMs: RUN_IDLE_TIMEOUT_MS,
		});
		const delivered: unknown[] = [];
		run.session = {
			start: () => {},
			dispose: () => {},
		};
		const writer = new StepWriter(model);
		run.attach(writer, [baseUser], false);
		const callPromise = run.onBridgeCall({
			name: toolName,
			arguments: {},
			abandoned: new AbortController().signal,
		}).then((res) => {
			delivered.push(res);
			return res;
		});
		await new Promise((r) => setTimeout(r, 180));
		assert.equal(run.parked, true);
		const parkedAssistant = writer.partial;
		return { run, parkedAssistant, callPromise, delivered };
	};

	// 1. Practice mode: problem + practice-thinking (text + image)
	{
		const { run, parkedAssistant, callPromise, delivered } = await setupParked("problem");
		const callBlock = parkedAssistant.content.find((p) => p.type === "toolCall") as { id: string };
		const toolResult = {
			role: "toolResult" as const,
			toolCallId: callBlock.id,
			toolName: "problem",
			content: [{ type: "text" as const, text: "Problem opened" }],
			isError: false,
			timestamp: 2,
		};
		const practiceThinking = {
			role: "user" as const,
			content: [
				{ type: "text" as const, text: "[practice-thinking] Here is my sketch:" },
				{ type: "image" as const, data: "base64sketch==", mimeType: "image/png" },
			],
			timestamp: 3,
		};
		const messages = [baseUser, parkedAssistant, toolResult, practiceThinking];
		const plan = run.planResume(messages, signature, true);
		assert.ok(plan, "planResume must bundle single parked problem + practice-thinking with image");
		assert.equal(plan.deliveries.length, 1);
		assert.deepEqual(plan.deliveries[0]!.result.content, [
			{ type: "text", text: "Problem opened\n\n[user]\n[practice-thinking] Here is my sketch:" },
			{ type: "image", data: "base64sketch==", mimeType: "image/png" },
		]);

		const writer2 = new StepWriter(model);
		run.resume(writer2, messages, plan);
		await callPromise;
		assert.equal(delivered.length, 1);
		run.close();
	}

	// 2. Side-question while parked
	{
		const { run, parkedAssistant } = await setupParked("quiz");
		const callBlock = parkedAssistant.content.find((p) => p.type === "toolCall") as { id: string };
		const toolResult = {
			role: "toolResult" as const,
			toolCallId: callBlock.id,
			toolName: "quiz",
			content: [{ type: "text" as const, text: "Quiz answered" }],
			isError: false,
			timestamp: 2,
		};
		const sideQ = { role: "user" as const, content: "Quick clarification on option B", timestamp: 3 };
		const plan = run.planResume([baseUser, parkedAssistant, toolResult, sideQ], signature, true);
		assert.ok(plan, "planResume must bundle trailing user message while parked");
		assert.deepEqual(plan.deliveries[0]!.result.content, [
			{ type: "text", text: "Quiz answered\n\n[user]\nQuick clarification on option B" },
		]);
		run.close();
	}

	// 3. Negative guards: terminalStopReason, unsurfaced, toolResult.isError, multiple parked calls
	{
		const { run, parkedAssistant } = await setupParked("problem");
		const callBlock = parkedAssistant.content.find((p) => p.type === "toolCall") as { id: string };
		const okResult = {
			role: "toolResult" as const,
			toolCallId: callBlock.id,
			toolName: "problem",
			content: [{ type: "text" as const, text: "ok" }],
			isError: false,
			timestamp: 2,
		};
		const trailing = { role: "user" as const, content: "extra", timestamp: 3 };

		// 3a. toolResult.isError === true -> rejected with trailing user
		assert.equal(run.planResume([baseUser, parkedAssistant, { ...okResult, isError: true }, trailing], signature, true), null);

		// 3b. terminalStopReason set -> rejected with trailing user (but allowed without trailing user)
		run.endTurn("stop");
		assert.equal(run.planResume([baseUser, parkedAssistant, okResult, trailing], signature, true), null);
		assert.ok(run.planResume([baseUser, parkedAssistant, okResult], signature, true));
		run.close();
	}

	// 3c. unsurfaced non-empty -> rejected with trailing user
	{
		const { run, parkedAssistant } = await setupParked("problem");
		const callBlock = parkedAssistant.content.find((p) => p.type === "toolCall") as { id: string };
		const okResult = {
			role: "toolResult" as const,
			toolCallId: callBlock.id,
			toolName: "problem",
			content: [{ type: "text" as const, text: "ok" }],
			isError: false,
			timestamp: 2,
		};
		const trailing = { role: "user" as const, content: "extra", timestamp: 3 };
		void run.onBridgeCall({ name: "problem", arguments: {}, abandoned: new AbortController().signal });
		assert.equal(run.planResume([baseUser, parkedAssistant, okResult, trailing], signature, true), null);
		run.close();
	}

	// 3d. multiple parked calls -> rejected with trailing user
	{
		const run = createRun({
			key: "park-multi-reject",
			signature,
			tools: [{ name: "lookup", description: "lookup", inputSchema: { type: "object", properties: {} } }],
			idleMs: RUN_IDLE_TIMEOUT_MS,
		});
		run.session = { start: () => {}, dispose: () => {} };
		const writer = new StepWriter(model);
		run.attach(writer, [baseUser], false);
		void run.onBridgeCall({ name: "lookup", arguments: { a: 1 }, abandoned: new AbortController().signal });
		void run.onBridgeCall({ name: "lookup", arguments: { a: 2 }, abandoned: new AbortController().signal });
		await new Promise((r) => setTimeout(r, 180));
		assert.equal(run.parked, true);
		const calls = writer.partial.content.filter((p) => p.type === "toolCall") as Array<{ id: string }>;
		assert.equal(calls.length, 2);
		const results = calls.map((c, idx) => ({
			role: "toolResult" as const,
			toolCallId: c.id,
			toolName: "lookup",
			content: [{ type: "text" as const, text: `r${idx}` }],
			isError: false,
			timestamp: 2 + idx,
		}));
		const trailing = { role: "user" as const, content: "extra", timestamp: 5 };
		assert.equal(run.planResume([baseUser, writer.partial, ...results, trailing], signature, true), null);
		assert.ok(run.planResume([baseUser, writer.partial, ...results], signature, true));
		run.close();
	}
});

test("PARKED_TOOL_TIMEOUT_MS timer uses oldest call receivedAt and second call does not extend it", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const run = createRun({
		key: "park-oldest-timeout",
		signature: "sig-timer",
		tools: [{ name: "lookup", description: "lookup", inputSchema: { type: "object", properties: {} } }],
		idleMs: RUN_IDLE_TIMEOUT_MS,
	});
	run.session = { start: () => {}, dispose: () => {} };
	const writer = new StepWriter(makeDummyModel());
	run.attach(writer, [{ role: "user", content: "hi", timestamp: 1 }], false);

	void run.onBridgeCall({ name: "lookup", arguments: { i: 1 }, abandoned: new AbortController().signal });
	t.mock.timers.tick(200); // surface debounce fires at 150ms, parks at t=200
	assert.equal(run.parked, true);

	// Advance 100s, then arrive second parked call
	t.mock.timers.tick(100_000);
	assert.equal(run.closed, false);
	void run.onBridgeCall({ name: "lookup", arguments: { i: 2 }, abandoned: new AbortController().signal });

	// At t=164s (< 165s from oldest call), still open; at t=166s (> 165s from oldest call, only 66s from second call), closed!
	t.mock.timers.tick(64_000);
	assert.equal(run.closed, false, "must stay open before oldest call reaches 165s");
	t.mock.timers.tick(2_000);
	assert.equal(run.closed, true, "second parked call must not extend timeout past oldest call's 165s");
});

test("background steer borrows foreground run and returns to idle; background-owned run closes; policy revocation aborts background turns", async () => {
	const model = makeDummyModel();
	const binary = { path: FIXTURE, kind: "cli" as const };
	configureAntigravityPreferences(() => ({ enabled: true, allowBackgroundUse: true }));
	configureAntigravityTestDeps({
		resolveBinary: async () => binary,
		tokenPresent: async () => true,
		probeModels: async () => [model],
	});
	await refreshAntigravity(true);

	const user1 = { role: "user" as const, content: "hello", timestamp: 1 };

	// 1. Background steer borrowing a foreground run returns to foreground idle on stop
	const fgRun = createRun({ key: "fg-borrow-1", signature: "sig-fg", tools: [], idleMs: RUN_IDLE_TIMEOUT_MS, background: false });
	fgRun.session = { start: () => {}, dispose: () => {} };
	const w1 = new StepWriter(model);
	fgRun.attach(w1, [user1], false);
	fgRun.text("ok");
	fgRun.endTurn("stop");
	assert.equal(fgRun.idle, true);
	assert.equal(fgRun.background, false);

	const assistant1 = w1.partial;
	const steerMsg = { role: "user" as const, content: "background steer", timestamp: 2 };
	assert.equal(fgRun.canContinueIdle([user1, assistant1, steerMsg], "sig-fg"), true);
	const w2 = new StepWriter(model);
	fgRun.continueIdle(w2, [user1, assistant1, steerMsg], true, true);
	assert.equal(fgRun.background, true, "borrowing run becomes background-active during turn");
	fgRun.text("ok");
	fgRun.endTurn("stop");
	assert.equal(fgRun.idle, true, "borrowed foreground run returns to idle on stop");
	assert.equal(fgRun.closed, false);
	assert.equal(fgRun.background, false, "borrowed foreground run clears activeTurnBackground after stop");

	// 2. Background-created run closes on stop
	const bgRun = createRun({ key: "bg-owned-1", signature: "sig-bg", tools: [], idleMs: RUN_IDLE_TIMEOUT_MS, background: true });
	bgRun.session = { start: () => {}, dispose: () => {} };
	const wBg = new StepWriter(model);
	bgRun.attach(wBg, [user1], true);
	bgRun.text("ok");
	bgRun.endTurn("stop");
	assert.equal(bgRun.closed, true, "background-created run must close on stop");

	// 3. Policy revocation aborts active/parked background turns (including borrowed foreground run) while keeping pure foreground run
	const pureFg = createRun({ key: "pure-fg-keep", signature: "sig-fg", tools: [], idleMs: RUN_IDLE_TIMEOUT_MS, background: false });
	pureFg.session = { start: () => {}, dispose: () => {} };
	const wPureFg = new StepWriter(model);
	pureFg.attach(wPureFg, [user1], false);
	pureFg.text("ok");
	pureFg.endTurn("stop");
	assert.equal(pureFg.idle, true);

	// Borrow fgRun again as background and leave it running
	const assistant2 = w2.partial;
	const steer2 = { role: "user" as const, content: "another steer", timestamp: 3 };
	const w3 = new StepWriter(model);
	fgRun.continueIdle(w3, [user1, assistant1, steerMsg, assistant2, steer2], true, true);
	assert.equal(fgRun.background, true);

	// Also create a parked background run
	const parkedBg = createRun({
		key: "parked-bg-revoke",
		signature: "sig-bg-park",
		tools: [{ name: "lookup", description: "lookup", inputSchema: { type: "object", properties: {} } }],
		idleMs: RUN_IDLE_TIMEOUT_MS,
		background: true,
	});
	parkedBg.session = { start: () => {}, dispose: () => {} };
	const wParkedBg = new StepWriter(model);
	parkedBg.attach(wParkedBg, [user1], true);
	void parkedBg.onBridgeCall({ name: "lookup", arguments: {}, abandoned: new AbortController().signal });
	await new Promise((r) => setTimeout(r, 180));
	assert.equal(parkedBg.parked, true);

	// Revoke allowBackgroundUse
	configureAntigravityPreferences(() => ({ enabled: true, allowBackgroundUse: false }));
	notifyAntigravityPolicyChange();

	assert.equal(antigravityBackgroundAllowed(), false);
	assert.equal(fgRun.closed, true, "borrowed background turn must abort and close on policy revocation");
	assert.equal(parkedBg.closed, true, "parked background run must close on policy revocation");
	assert.equal(pureFg.idle, true, "pure foreground run must survive background policy revocation");
	assert.equal(pureFg.closed, false);

	pureFg.close();
});

test("offerWorkerContinuation handoff under createWorkerRequestScope keeps parked Antigravity run alive past slice abort and closes on owner abort", async () => {
	const dir = makeTempDir("agy-worker-scope-");
	const logPath = path.join(dir, "acp-scope.log");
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

	const scope = createWorkerRequestScope(streamAntigravity(() => false));
	const sid = "chat-worker-scope-handoff";
	const model = discovered[0] as Model<Api>;
	const tools = [
		{
			name: "lookup",
			description: "Lookup",
			parameters: Type.Object({ topic: Type.String() }),
		},
	];
	const stream = scope.streamFn(
		model,
		normalizeContext({
			systemPrompt: "You are a tutor.",
			messages: [{ role: "user", content: "Please use the tool now.", timestamp: 1 }],
			tools,
		}),
		{ sessionId: sid },
	);

	const result = await stream.result();
	assert.equal(result.stopReason, "toolUse");
	const run = findRun(`session:${sid}`);
	assert.ok(run, "parked run must exist after slice completes toolUse");
	assert.equal(run.parked, true);
	assert.equal(run.closed, false, "parked run must survive slice-level abort via offerWorkerContinuation");

	scope.close();
	assert.equal(run.closed, true, "closing worker scope must abort owner and dispose parked Antigravity run");
});

test("pre-aborted options.signal short-circuits before registry lookup without evicting an existing warm/parked run", async () => {
	const model = makeDummyModel();
	const sid = "keep-on-preabort";
	const run = createRun({ key: `session:${sid}`, signature: "sig", tools: [], idleMs: RUN_IDLE_TIMEOUT_MS });
	run.session = { start: () => {}, dispose: () => {} };
	const w = new StepWriter(model);
	run.attach(w, [{ role: "user", content: "hi", timestamp: 1 }], false);
	run.text("ok");
	run.endTurn("stop");
	assert.equal(run.idle, true);

	const preAborted = new AbortController();
	preAborted.abort();
	const res = await streamAntigravity(() => false)(
		model,
		normalizeContext({ systemPrompt: "", messages: [{ role: "user", content: "next", timestamp: 2 }], tools: [] }),
		{ sessionId: sid, signal: preAborted.signal },
	).result();
	assert.equal(res.stopReason, "aborted");
	assert.equal(findRun(`session:${sid}`), run, "pre-aborted call must not evict existing run");
	assert.equal(run.idle, true);
	assert.equal(run.closed, false);

	run.close();
});

test("renderTranscript filters aborted/error assistant turns + orphaned tool results and prunes earlier images", () => {
	const messages = [
		{
			role: "user" as const,
			content: [
				{ type: "text" as const, text: "Earlier prompt" },
				{ type: "image" as const, data: "old-img-1", mimeType: "image/png" },
			],
		},
		{
			role: "assistant" as const,
			stopReason: "toolUse" as const,
			content: [{ type: "toolCall" as const, id: "ok-call", name: "lookup", arguments: { q: "1" } }],
		},
		{
			role: "toolResult" as const,
			toolCallId: "ok-call",
			toolName: "lookup",
			content: [
				{ type: "text" as const, text: "valid tool text" },
				{ type: "image" as const, data: "old-tool-img", mimeType: "image/png" },
			],
			isError: false,
		},
		{
			role: "assistant" as const,
			stopReason: "aborted" as const,
			content: [
				{ type: "text" as const, text: "ABORTED-TEXT" },
				{ type: "toolCall" as const, id: "aborted-call", name: "lookup", arguments: {} },
			],
		},
		{
			role: "toolResult" as const,
			toolCallId: "aborted-call",
			toolName: "lookup",
			content: [{ type: "text" as const, text: "ORPHAN-ABORTED-RESULT" }],
			isError: true,
		},
		{
			role: "assistant" as const,
			stopReason: "error" as const,
			content: [
				{ type: "text" as const, text: "ERROR-TEXT" },
				{ type: "toolCall" as const, id: "error-call", name: "lookup", arguments: {} },
			],
		},
		{
			role: "toolResult" as const,
			toolCallId: "error-call",
			toolName: "lookup",
			content: [{ type: "text" as const, text: "ORPHAN-ERROR-RESULT" }],
			isError: true,
		},
		{
			role: "assistant" as const,
			stopReason: "stop" as const,
			content: [{ type: "text" as const, text: "Last valid assistant reply" }],
		},
		{
			role: "user" as const,
			content: [
				{ type: "text" as const, text: "Current prompt" },
				{ type: "image" as const, data: "fresh-img", mimeType: "image/jpeg" },
			],
		},
	];

	const blocks = renderTranscript(messages as never, { images: true });
	const joined = blocks.map((b) => (b.type === "text" ? b.text : `[IMG:${b.data}]`)).join("\n");

	assert.equal(joined.includes("ABORTED-TEXT"), false);
	assert.equal(joined.includes("ORPHAN-ABORTED-RESULT"), false);
	assert.equal(joined.includes("ERROR-TEXT"), false);
	assert.equal(joined.includes("ORPHAN-ERROR-RESULT"), false);
	assert.equal(joined.includes("old-img-1"), false);
	assert.equal(joined.includes("old-tool-img"), false);
	assert.match(joined, /\[earlier image omitted\]/);
	assert.match(joined, /Last valid assistant reply/);
	assert.ok(blocks.some((b) => b.type === "image" && b.data === "fresh-img" && b.mimeType === "image/jpeg"), "current user image must be preserved");
});

test("messageKey detects user image data mutations and tool-result content mutations; signature detects tool schema changes", async () => {
	const u1 = { role: "user" as const, content: [{ type: "text" as const, text: "look" }, { type: "image" as const, data: "AAA", mimeType: "image/png" }], timestamp: 1 };
	const u2 = { role: "user" as const, content: [{ type: "text" as const, text: "look" }, { type: "image" as const, data: "BBB", mimeType: "image/png" }], timestamp: 1 };
	assert.notEqual(messageKey(u1), messageKey(u2));

	const r1 = { role: "toolResult" as const, toolCallId: "c1", toolName: "lookup", content: [{ type: "text" as const, text: "alpha" }], isError: false, timestamp: 1 };
	const r2 = { role: "toolResult" as const, toolCallId: "c1", toolName: "lookup", content: [{ type: "text" as const, text: "beta" }], isError: false, timestamp: 1 };
	assert.notEqual(messageKey(r1), messageKey(r2));

	// Verify tool schema change invalidates warm/idle signature in streamAntigravity
	const dir = makeTempDir("agy-schema-sig-");
	const logPath = path.join(dir, "acp-sig.log");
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

	const streamFn = streamAntigravity(() => false);
	const model = discovered[0] as Model<Api>;
	const sid = "chat-schema-sig";
	const toolV1 = [{ name: "lookup", description: "Lookup", parameters: Type.Object({ q: Type.String() }) }];
	const toolV2 = [{ name: "lookup", description: "Lookup", parameters: Type.Object({ q: Type.Number() }) }];

	const reply1 = await streamFn(
		model,
		normalizeContext({ systemPrompt: "Sys", messages: [u1], tools: toolV1 }),
		{ sessionId: sid },
	).result();
	const run1 = findRun(`session:${sid}`);
	assert.ok(run1 && run1.idle);

	const reply2 = await streamFn(
		model,
		normalizeContext({ systemPrompt: "Sys", messages: [u1, reply1, { role: "user", content: "next", timestamp: 2 }], tools: toolV2 }),
		{ sessionId: sid },
	).result();
	assert.equal(reply2.stopReason, "stop");
	assert.equal(run1.closed, true, "changed tool schema must invalidate old run signature");
	const entries = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { type: string; method?: string });
	assert.equal(entries.filter((e) => e.type === "request" && e.method === "session/new").length, 2, "schema change must open a fresh ACP session");
	findRun(`session:${sid}`)?.close();
});

test("detectDroppedQuestionTool and dropped-question / blank-turn recovery handle real leaks, subagent-steer, and 2-retry cap", async () => {
	assert.equal(detectDroppedQuestionTool("Here is the quick question for you:", "", [{ name: "quiz" }, { name: "probe" }]), "quiz");
	assert.equal(detectDroppedQuestionTool("", "Drafting distractors with Option A and Option B", [{ name: "probe" }]), "probe");
	assert.equal(detectDroppedQuestionTool("Does this sequence work for you?", "option a", [{ name: "quiz" }]), null);
	assert.equal(detectDroppedQuestionTool("Option B is wrong because the entropy increases.", "Explain why option B was wrong.", [{ name: "quiz" }]), null);
	assert.equal(detectDroppedQuestionTool("Here is the quick question:", "", [{ name: "lookup" }]), null);

	// Exact real-world cases from chat_mx54yht6_8b973735.json (msg 24, msg 34, msg 36)
	const quizAndProbeTools = [{ name: "probe" }, { name: "quiz" }];
	assert.equal(
		detectDroppedQuestionTool(
			"...meanwhile, make your call on this prediction.",
			"Structuring an initial predictive prompt... Formulating a targeted comparative prediction... Structuring the choices around these specific structures",
			[{ name: "quiz" }],
		),
		"quiz",
	);
	assert.equal(
		detectDroppedQuestionTool(
			"Let's test this model on a fresh set of aromatic aldehydes...",
			"Distractor options...",
			[{ name: "quiz" }],
		),
		"quiz",
	);
	assert.equal(
		detectDroppedQuestionTool(
			"...without actually firing the `quiz` tool call... Here is the actual check now, holding steric crowding completely constant...",
			"omitted the evaluation trigger... Revising substituent choices...",
			quizAndProbeTools,
		),
		"quiz",
	);
	// Also verify text-only and thinking-only triggers for msg 24 / 34 / 36
	assert.equal(detectDroppedQuestionTool("...meanwhile, make your call on this prediction.", "", [{ name: "quiz" }]), "quiz");
	assert.equal(detectDroppedQuestionTool("Let's test this model on a fresh set of aromatic aldehydes...", "", [{ name: "quiz" }]), "quiz");
	assert.equal(detectDroppedQuestionTool("Here is the actual check now, holding steric crowding completely constant...", "", [{ name: "quiz" }]), "quiz");
	assert.equal(detectDroppedQuestionTool("", "omitted the evaluation trigger... Revising substituent choices...", [{ name: "quiz" }]), "quiz");

	// Exact post-d694ece0 Aldehydes turn [64] from chat_mx54yht6_8b973735.json
	const turn64Text =
		"So semicarbazide reacts at the unhindered terminal NH2.\n\nOne quick check to lock in this whole section, and then we move straight to Clemmensen & Wolff–Kishner reductions";
	const turn64Thinking =
		"Closing the addition-elimination sequence with a semicarbazide trap test... Formulating the final concept check around this lone-pair availability constraint...";
	assert.equal(detectDroppedQuestionTool(turn64Text, turn64Thinking, quizAndProbeTools), "quiz");
	assert.equal(detectDroppedQuestionTool(turn64Text, "", [{ name: "quiz" }]), "quiz");
	assert.equal(detectDroppedQuestionTool("", turn64Thinking, [{ name: "quiz" }]), "quiz");

	// Broadened prose patterns & trailing question detection vs legitimate conversational/visual-wait exclusions
	assert.equal(detectDroppedQuestionTool("Your turn: predict which carbonyl reacts faster.", "", [{ name: "quiz" }]), "quiz");
	assert.equal(detectDroppedQuestionTool("Before we move on, let's test this rule on ketones.", "", [{ name: "quiz" }]), "quiz");
	assert.equal(detectDroppedQuestionTool("Can you rank these three aldehydes by hydration equilibrium?", "", [{ name: "quiz" }]), "quiz");
	assert.equal(
		detectDroppedQuestionTool("Hydration depends on both electrophilicity and sterics.\n\nWhich substrate has the larger K_hyd?", "", [{ name: "quiz" }]),
		"quiz",
	);
	assert.equal(detectDroppedQuestionTool("Ready?", "", [{ name: "quiz" }]), null);

	// Legitimate async visual/demo wait turns (like [52]) must return null
	assert.equal(
		detectDroppedQuestionTool("Let's hold for a moment while that simulator builds so we can inspect the curve together.", "", [{ name: "quiz" }]),
		null,
	);
	assert.equal(
		detectDroppedQuestionTool("Once the diagram arrives, we'll trace the mechanism — ready to inspect it?", "", [{ name: "quiz" }]),
		null,
	);
	assert.equal(
		detectDroppedQuestionTool("Please wait for the visual to finish rendering.", "", [{ name: "quiz" }]),
		null,
	);

	// Prober mode (probe + probe_done, no quiz): prose with 0 tool calls triggers probe/recall; handoff returns null
	const proberTools = [{ name: "probe" }, { name: "recall" }, { name: "probe_done" }];
	assert.equal(
		detectDroppedQuestionTool("Let's look at carbonyl reactivity together.", "", proberTools),
		"probe",
	);
	assert.equal(
		detectDroppedQuestionTool("Quick recall check before we continue.", "Using recall tool for memory check.", proberTools),
		"recall",
	);
	assert.equal(
		detectDroppedQuestionTool("Your baseline assessment is recorded; teaching phase takes over from here.", "", proberTools),
		null,
	);
	assert.equal(
		detectDroppedQuestionTool("Does this sequence work for you?", "", proberTools),
		null,
	);

	// Leaked tool names take precedence over regexes (even for ask_user_question fallback)
	assert.equal(
		detectDroppedQuestionTool("Done with that part.", "", [{ name: "quiz" }, { name: "explain" }], ["explain"]),
		"explain",
	);
	assert.equal(
		detectDroppedQuestionTool("Which path should we take?", "", [{ name: "ask_user_question" }], ["ask_user_question"]),
		"ask_user_question",
	);
	assert.equal(
		detectDroppedQuestionTool("Which path should we take?", "", [{ name: "ask_user_question" }], []),
		null,
	);

	// 2-retry cap on dropped-question recovery
	{
		const starts: string[] = [];
		const run = createRun({
			key: "dropped-q-recovery",
			signature: "sig-dq",
			tools: [{ name: "quiz", description: "Quiz", inputSchema: { type: "object", properties: {} } }],
			idleMs: RUN_IDLE_TIMEOUT_MS,
		});
		run.session = {
			start: (blocks) => {
				starts.push(blocks.map((b) => (b.type === "text" ? b.text : "")).join(""));
			},
			dispose: () => {},
		};
		const writer = new StepWriter(makeDummyModel());
		run.attach(writer, [{ role: "user", content: "Quiz me", timestamp: 1 }], false);
		run.text("Here is the quick check question for you:");
		run.endTurn("stop");
		assert.equal(starts.length, 1);
		assert.match(starts[0]!, /mcp_learnharness_quiz/);
		assert.equal(writer.ended, false, "first dropped-question stop triggers retry 1");

		run.text("Here is the actual check now:");
		run.endTurn("stop");
		assert.equal(starts.length, 2);
		assert.match(starts[1]!, /mcp_learnharness_quiz/);
		assert.equal(writer.ended, false, "second dropped-question stop triggers retry 2");

		// Third stop without tool call must finish normally (2-retry cap)
		run.text("Here is the quick check question again:");
		run.endTurn("stop");
		assert.equal(starts.length, 2, "must not retry a third time");
		assert.equal(writer.ended, true);
		assert.equal((await writer.out.result()).stopReason, "stop");
		run.close();
	}

	// Dropped-question recovery fires on subagent-steer (background = true) conversation turn
	{
		const starts: string[] = [];
		const run = createRun({
			key: "dropped-q-steer-bg",
			signature: "sig-dq-bg",
			tools: [{ name: "quiz", description: "Quiz", inputSchema: { type: "object", properties: {} } }],
			idleMs: RUN_IDLE_TIMEOUT_MS,
			background: false,
		});
		run.session = {
			start: (blocks) => {
				starts.push(blocks.map((b) => (b.type === "text" ? b.text : "")).join(""));
			},
			dispose: () => {},
		};
		const writer = new StepWriter(makeDummyModel());
		run.attach(writer, [{ role: "user", content: "[subagent visual finished]", timestamp: 1 }], true);
		run.thinking("Distractor options...");
		run.text("Let's test this model on a fresh set of aromatic aldehydes...");
		run.endTurn("stop");
		assert.equal(starts.length, 1, "subagent-steer turn with quiz tool must still trigger dropped-question recovery");
		assert.match(starts[0]!, /mcp_learnharness_quiz/);
		assert.equal(writer.ended, false);
		run.close();
	}

	// Blank-turn recovery fires for empty text or leaked-[tool call: ...]-only turns with zero tool calls
	{
		const starts: string[] = [];
		const run = createRun({
			key: "blank-turn-recovery",
			signature: "sig-blank",
			tools: [{ name: "probe", description: "Probe", inputSchema: { type: "object", properties: {} } }],
			idleMs: RUN_IDLE_TIMEOUT_MS,
		});
		run.session = {
			start: (blocks) => {
				starts.push(blocks.map((b) => (b.type === "text" ? b.text : "")).join(""));
			},
			dispose: () => {},
		};
		const writer = new StepWriter(makeDummyModel());
		run.attach(writer, [{ role: "user", content: "Start", timestamp: 1 }], false);
		run.thinking("Thinking only, forgot to emit output");
		run.endTurn("stop");
		assert.equal(starts.length, 1);
		assert.match(starts[0]!, /no visible reply or tool call/i);
		assert.equal(writer.ended, false);

		// Second attempt emits ONLY a leaked pseudo-tool-call line (stripped to "") and no trailing newline
		run.text("\n\n[tool call: mcp_learnharness_probe]");
		run.endTurn("stop");
		assert.equal(starts.length, 2, "leaked-only turn must sanitize to blank and trigger retry 2");
		assert.match(starts[1]!, /no visible reply or tool call/i);
		assert.equal(writer.ended, false);

		// Third attempt also blank -> hits 2-retry cap and finishes
		run.endTurn("stop");
		assert.equal(starts.length, 2);
		assert.equal(writer.ended, true);
		const msg = await writer.out.result();
		assert.equal(msg.stopReason, "stop");
		assert.deepEqual(
			msg.content.filter((p) => p.type === "text"),
			[],
		);
		run.close();
	}

	// Leaked tool call stripped by LeakedToolCallFilter triggers recovery via StepWriter.leakedToolNames even when filtered prose has no signal
	{
		const starts: string[] = [];
		const run = createRun({
			key: "leaked-tool-recovery",
			signature: "sig-leaked",
			tools: [
				{ name: "quiz", description: "Quiz", inputSchema: { type: "object", properties: {} } },
				{ name: "explain", description: "Explain", inputSchema: { type: "object", properties: {} } },
			],
			idleMs: RUN_IDLE_TIMEOUT_MS,
		});
		run.session = {
			start: (blocks) => {
				starts.push(blocks.map((b) => (b.type === "text" ? b.text : "")).join(""));
			},
			dispose: () => {},
		};
		const writer = new StepWriter(makeDummyModel());
		run.attach(writer, [{ role: "user", content: "Continue", timestamp: 1 }], false);
		run.text("Here is the summary.\n\n[tool call: mcp_learnharness_explain]\n");
		assert.deepEqual(writer.leakedToolNames, ["explain"]);
		run.endTurn("stop");
		assert.equal(starts.length, 1, "stripped leaked tool call must still trigger retry");
		assert.match(starts[0]!, /mcp_learnharness_explain/);
		assert.match(starts[0]!, /Never print \[tool call: \.\.\.\] or <tool_call> text/);
		assert.equal(writer.ended, false);

		// Retry 2: leaked quiz on second attempt uses attempt-2 leaked name (quiz, not explain)
		run.text("Next step.\n\n[tool call: mcp_learnharness_quiz]");
		run.endTurn("stop");
		assert.equal(starts.length, 2);
		assert.match(starts[1]!, /mcp_learnharness_quiz/);
		run.close();
	}

	// Post-probe_done closing turn in AntigravityRun must NOT falsely trigger prober retry
	{
		const starts: string[] = [];
		const run = createRun({
			key: "prober-concluded-closing",
			signature: "sig-prober-done",
			tools: [
				{ name: "probe", description: "Probe", inputSchema: { type: "object", properties: {} } },
				{ name: "probe_done", description: "Probe Done", inputSchema: { type: "object", properties: {} } },
			],
			idleMs: RUN_IDLE_TIMEOUT_MS,
		});
		run.session = {
			start: (blocks) => {
				starts.push(blocks.map((b) => (b.type === "text" ? b.text : "")).join(""));
			},
			dispose: () => {},
		};
		const writer = new StepWriter(makeDummyModel());
		run.attach(
			writer,
			[
				{ role: "user", content: "I get nucleophilic attack now.", timestamp: 1 },
				{
					role: "toolResult",
					toolCallId: "tc-pd",
					toolName: "probe_done",
					content: [{ type: "text", text: "Assessment recorded" }],
					isError: false,
					timestamp: 2,
				},
			],
			false,
		);
		run.text("Great, we're ready to begin the lesson.");
		run.endTurn("stop");
		assert.equal(starts.length, 0, "post-probe_done closing sentence must not retry probe");
		assert.equal(writer.ended, true);
		run.close();
	}
});

test("StepWriter and stripLeakedToolCallLines strip pseudo-tool-call lines in streaming without delaying normal prose", async () => {
	assert.equal(stripLeakedToolCallLines("\n\n[tool call: mcp_learnharness_probe]\n"), "");
	assert.equal(stripLeakedToolCallLines("\n\n[tool call: mcp_learnharness_probe]\n\nHello"), "Hello");
	assert.equal(
		stripLeakedToolCallLines("Before.\n\n[tool call: mcp_learnharness_probe]\n\n[tool call quiz]\n\nAfter."),
		"Before.\n\nAfter.",
	);
	assert.equal(stripLeakedToolCallLines("Check $[0, 1)$ and [foo](bar)."), "Check $[0, 1)$ and [foo](bar).");

	const cases = [
		{
			name: "single-chunk leaked line before prose",
			chunks: ["\n\n[tool call: mcp_learnharness_probe]\n\nHere is what happens."],
			expected: "Here is what happens.",
		},
		{
			name: "leaked line between paragraphs collapses blank lines",
			chunks: ["Para 1.\n\n[tool call: mcp_learnharness_probe]\n\nPara 2."],
			expected: "Para 1.\n\nPara 2.",
		},
		{
			name: "arbitrary char-by-char splits with xml and bracket tags",
			chunks: Array.from("Intro.\n\n  [tool call: probe]  \n\n<tool_call name=\"quiz\">\n</tool_call>\n\nOutro."),
			expected: "Intro.\n\nOutro.",
		},
		{
			name: "leaked line without trailing newline dropped on done",
			chunks: ["Done soon.\n\n[tool call: mcp_learnharness_probe_done]"],
			expected: "Done soon.\n",
		},
		{
			name: "legitimate incomplete [tool prefix preserved on done",
			chunks: ["[tool"],
			expected: "[tool",
		},
		{
			name: "legitimate math and markdown links preserved",
			chunks: ["$[0, 1)$\n", "[foo](bar)\n", "[toolbox] stays"],
			expected: "$[0, 1)$\n[foo](bar)\n[toolbox] stays",
		},
	];

	for (const c of cases) {
		const writer = new StepWriter(makeDummyModel());
		for (const chunk of c.chunks) writer.text(chunk);
		writer.done("stop");
		const result = await writer.out.result();
		const text = result.content.filter((p) => p.type === "text").map((p) => p.text).join("");
		assert.equal(text, c.expected, c.name);
	}

	// Verify zero streaming lag for normal prose / math / markdown links
	{
		const writer = new StepWriter(makeDummyModel());
		const deltas: string[] = [];
		const drain = (async () => {
			for await (const ev of writer.out) {
				if (ev.type === "text_delta") deltas.push(ev.delta);
			}
		})();
		assert.equal(writer.text("$[0, 1)$"), "$[0, 1)$");
		assert.equal(
			(writer.partial.content[0] as { text?: string } | undefined)?.text,
			"$[0, 1)$",
			"math chunk must flush immediately without waiting for newline",
		);
		assert.equal(writer.text("\n"), "\n");
		assert.equal(writer.text("[foo](bar)"), "[foo](bar)");
		assert.equal(
			(writer.partial.content[0] as { text?: string } | undefined)?.text,
			"$[0, 1)$\n[foo](bar)",
			"markdown link must flush immediately",
		);
		writer.done("stop");
		await drain;
		assert.equal(deltas.join(""), "$[0, 1)$\n[foo](bar)");
	}

	// Verify leaked-only text before toolCall() leaves no empty text block
	{
		const writer = new StepWriter(makeDummyModel());
		writer.text("\n\n[tool call: mcp_learnharness_probe]\n");
		writer.toolCall({ id: "tc-1", name: "probe", arguments: {} });
		writer.done("toolUse");
		const result = await writer.out.result();
		assert.equal(result.content.length, 1);
		assert.equal(result.content[0]?.type, "toolCall");
		assert.deepEqual(writer.leakedToolNames, ["probe"]);
	}

	// Verify LeakedToolCallFilter normalizes leaked tool names across bracketed & XML formats
	{
		const filter = new LeakedToolCallFilter();
		const chunked = Array.from(
			"Text.\n[tool call: mcp_learnharness_quiz]\n[tool call explain]\n<tool_call name=\"mcp_learnharness_recall\">\n</tool_call>\n[tool call: mcp__learnharness__problem]\n",
		);
		let out = "";
		for (const ch of chunked) out += filter.push(ch);
		out += filter.flush();
		assert.equal(out, "Text.\n");
		assert.deepEqual(filter.leakedToolNames, ["quiz", "explain", "recall", "problem"]);
	}
});

test("explicit ACP stopReason mapping rejects cancelled, refusal, and max_turn_requests with partial text and never retains idle", async () => {
	const dir = makeTempDir("agy-stop-reasons-");
	const logPath = path.join(dir, "acp-stop.log");
	process.env.FAKE_ACP_LOG = logPath;

	const binary = { path: FIXTURE, kind: "cli" as const };
	const discovered = await probeAntigravityModels(binary);
	configureAntigravityPreferences(() => ({ enabled: true, allowBackgroundUse: true }));
	configureAntigravityTestDeps({
		resolveBinary: async () => binary,
		tokenPresent: async () => true,
		probeModels: async () => discovered,
	});
	await refreshAntigravity(true);

	const streamFn = streamAntigravity(() => false);
	const model = discovered[0] as Model<Api>;

	const cases = [
		{ trigger: "[stop:cancelled]", expectedStop: "aborted", expectedMsg: /cancelled/i },
		{ trigger: "[stop:refusal]", expectedStop: "error", expectedMsg: /refused/i },
		{ trigger: "[stop:max_turn_requests]", expectedStop: "error", expectedMsg: /maximum number of requests/i },
	] as const;

	for (const [idx, c] of cases.entries()) {
		const sid = `stop-case-${idx}`;
		const res = await streamFn(
			model,
			normalizeContext({ systemPrompt: "Sys", messages: [{ role: "user", content: c.trigger, timestamp: idx + 1 }], tools: [] }),
			{ sessionId: sid },
		).result();
		assert.equal(res.stopReason, c.expectedStop);
		assert.match(res.errorMessage ?? "", c.expectedMsg);
		const partialText = res.content.filter((b) => b.type === "text").map((b) => b.text).join("");
		assert.match(partialText, /partial before/);
		assert.equal(findRun(`session:${sid}`), undefined, "non-stop terminal stopReason must close and never keep warm/idle");
	}

	// Verify max_tokens ("length") also closes and never keeps idle
	const lenRun = createRun({ key: "len-close-check", signature: "sig-len", tools: [], idleMs: RUN_IDLE_TIMEOUT_MS });
	lenRun.session = { start: () => {}, dispose: () => {} };
	const wLen = new StepWriter(model);
	lenRun.attach(wLen, [{ role: "user", content: "hi", timestamp: 1 }], false);
	lenRun.text("cut off");
	lenRun.endTurn("length");
	assert.equal(lenRun.idle, false);
	assert.equal(lenRun.closed, true);
	assert.equal((await wLen.out.result()).stopReason, "length");
});

test("fail-closed unsafe mode fails session creation without default, and allow_always-only permission is denied", async () => {
	const dir = makeTempDir("agy-fail-closed-");
	const logPath = path.join(dir, "acp-fail-closed.log");
	process.env.FAKE_ACP_LOG = logPath;
	const binary = { path: FIXTURE, kind: "cli" as const };
	const model = makeDummyModel(false);

	// 1. Unit check: allow_always-only permission request for a verified harness MCP tool is denied fail-closed
	const harnessCall = { name: "mcp__learnharness__lookup", serverName: "learnharness" };
	const tools = [{ name: "lookup" }];
	assert.deepEqual(
		selectPermissionOutcome(
			harnessCall,
			[
				{ optionId: "always", kind: "allow_always" },
				{ optionId: "deny", kind: "reject_once" },
			],
			tools,
		),
		{ outcome: { outcome: "selected", optionId: "deny" } },
	);
	assert.deepEqual(
		selectPermissionOutcome(
			harnessCall,
			[{ optionId: "always", kind: "allow_always" }],
			tools,
		),
		{ outcome: { outcome: "cancelled" } },
	);
	assert.deepEqual(
		selectPermissionOutcome(
			harnessCall,
			[
				{ optionId: "once", kind: "allow_once" },
				{ optionId: "always", kind: "allow_always" },
				{ optionId: "deny", kind: "reject_once" },
			],
			tools,
		),
		{ outcome: { outcome: "selected", optionId: "once" } },
	);

	// 2. End-to-end: allow_always-only permission over ACP results in rejection (never allow_always)
	process.env.FAKE_ACP_PERMISSION_JSON = JSON.stringify({
		toolCall: { toolCallId: "mcp-1", name: "mcp__learnharness__lookup", serverName: "learnharness" },
		options: [
			{ optionId: "always", name: "Always Allow", kind: "allow_always" },
			{ optionId: "deny-once", name: "Reject", kind: "reject_once" },
		],
	});
	configureAntigravityPreferences(() => ({ enabled: true, allowBackgroundUse: true }));
	configureAntigravityTestDeps({
		resolveBinary: async () => binary,
		tokenPresent: async () => true,
		probeModels: async () => [model],
	});
	await refreshAntigravity(true);

	const streamFn = streamAntigravity(() => false);
	const res = await streamFn(
		model,
		normalizeContext({
			systemPrompt: "Sys",
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
			tools: [{ name: "lookup", description: "Lookup", parameters: Type.Object({}) }],
		}),
		{ sessionId: "perm-deny-always" },
	).result();
	assert.equal(res.stopReason, "stop");
	findRun("session:perm-deny-always")?.close();

	const permEntries = fs
		.readFileSync(logPath, "utf8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l) as { type: string; outcome?: unknown })
		.filter((e) => e.type === "permission");
	assert.equal(permEntries.length, 1);
	assert.deepEqual(permEntries[0]!.outcome, { outcome: "selected", optionId: "deny-once" });

	// 3. End-to-end: yolo mode without default in availableModes throws and fails session creation
	delete process.env.FAKE_ACP_PERMISSION_JSON;
	process.env.FAKE_ACP_MODES_JSON = JSON.stringify({
		currentModeId: "yolo",
		availableModes: [{ id: "yolo", name: "YOLO" }],
	});
	const dummyRun = {
		tools: [],
		initSignal: new AbortController().signal,
		text: () => {},
		thinking: () => {},
		usage: () => {},
		fail: () => {},
		endTurn: () => {},
	} as unknown as AntigravityRun;
	await assert.rejects(
		() => openAntigravitySession(dummyRun, { binary, model }),
		/unsafe mode "yolo".*default/i,
	);
});

test("buildAntigravityChildEnv strips mixed-case credential and desktop env keys (Windows case-insensitivity)", () => {
	configureAppHeldEnvVars(() => ["OPENAI_API_KEY", "OpenRouter_Api_Key"]);
	const env = buildAntigravityChildEnv({
		NODE_ENV: "test",
		PATH: "C:\\Windows\\System32",
		OpenAi_Api_Key: "mixed-openai-secret",
		openrouter_api_key: "lower-openrouter-secret",
		gEmInI_aPi_KeY: "mixed-gemini-secret",
		Lh_Desktop_Api_Secret: "mixed-desktop-secret",
		lh_desktop_server: "http://127.0.0.1:9999",
		KEEP_ME: "safe-value",
	});
	assert.equal(env.OpenAi_Api_Key, undefined);
	assert.equal(env.openrouter_api_key, undefined);
	assert.equal(env.gEmInI_aPi_KeY, undefined);
	assert.equal(env.Lh_Desktop_Api_Secret, undefined);
	assert.equal(env.lh_desktop_server, undefined);
	assert.equal(env.KEEP_ME, "safe-value");
});

test("side-chat warm reuse matches multi-chunk trailing-newline replies via messageKey and reuses a single session/new", async () => {
	const dir = makeTempDir("agy-side-chat-warm-");
	const logPath = path.join(dir, "acp-side.log");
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

	const model = discovered[0] as Model<Api>;

	// 1. Direct messageKey + canContinueIdle verification
	const u1 = { role: "user" as const, content: "Explain derivatives", timestamp: 1 };
	const run = createRun({ key: "side-key-unit", signature: "sig-side", tools: [], idleMs: RUN_IDLE_TIMEOUT_MS });
	run.session = { start: () => {}, dispose: () => {} };
	const writer = new StepWriter(model);
	run.attach(writer, [u1], false);
	run.text("Part A ");
	run.thinking("internal thought");
	run.text("Part B\n");
	run.endTurn("stop");
	assert.equal(run.idle, true);

	const projectedAssistant = {
		role: "assistant" as const,
		content: [{ type: "text" as const, text: "Part A Part B" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: writer.partial.usage,
		stopReason: "stop" as const,
		timestamp: 2,
	};
	const u2 = { role: "user" as const, content: "Follow-up question", timestamp: 3 };
	assert.equal(run.canContinueIdle([u1, projectedAssistant, u2], "sig-side"), true);
	run.close();

	// 2. End-to-end two consecutive turns via sideChatModelTurns + streamSideAnswer
	const engine = { model, streamFn: streamAntigravity(() => false) };
	const thread = {
		id: "side-thread-1",
		open: true,
		anchor: { blockId: "b1", blockText: "Derivatives measure rate of change." },
		messages: [
			{ id: "q1", role: "user" as const, text: "What does that mean? [multi-chunk-newline]", at: new Date(1).toISOString() },
		],
	};
	const turns1 = sideChatModelTurns(thread as never, "Calculus lesson");
	const ans1 = await streamSideAnswer({
		engine,
		instructions: "Be concise.",
		turns: turns1,
		chatId: "chat-side-warm",
		threadId: thread.id,
	});
	assert.equal(ans1.outcome, "done");
	assert.equal(ans1.text, "Chunk one Chunk two.\n");

	const thread2 = {
		...thread,
		messages: [
			...thread.messages,
			{ id: "a1", role: "assistant" as const, text: ans1.text, at: new Date(2).toISOString(), model: model.id },
			{ id: "q2", role: "user" as const, text: "Give an example.", at: new Date(3).toISOString() },
		],
	};
	const turns2 = sideChatModelTurns(thread2 as never, "Calculus lesson");
	const ans2 = await streamSideAnswer({
		engine,
		instructions: "Be concise.",
		turns: turns2,
		chatId: "chat-side-warm",
		threadId: thread.id,
	});
	assert.equal(ans2.outcome, "done");

	const entries = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { type: string; method?: string });
	assert.equal(entries.filter((e) => e.type === "request" && e.method === "session/new").length, 1, "side-chat warm reuse must open only one ACP session");
	assert.equal(entries.filter((e) => e.type === "request" && e.method === "session/prompt").length, 2);
	closeAntigravityRuns();
});

test("ACP usage metadata is captured once per turn when reported while reusing idle session, and zeros stay untouched when omitted", async () => {
	const dir = makeTempDir("agy-usage-");
	const logPath = path.join(dir, "acp-usage.log");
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

	const streamFn = streamAntigravity(() => false);
	const model = discovered[0] as Model<Api>;
	const sid = "chat-usage-reuse";

	// Turn 1: PromptResponse _meta.usage reported
	process.env.FAKE_ACP_UPDATE_USAGE_JSON = JSON.stringify({
		usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 1, cacheWriteTokens: 0 },
	});
	process.env.FAKE_ACP_PROMPT_USAGE_JSON = JSON.stringify({
		_meta: {
			usage: { inputTokens: 120, outputTokens: 45, cacheReadTokens: 30, cacheWriteTokens: 15 },
		},
	});
	const u1 = { role: "user" as const, content: "Turn 1 [usage-turn]", timestamp: 1 };
	const r1 = await streamFn(
		model,
		normalizeContext({ systemPrompt: "Sys", messages: [u1], tools: [] }),
		{ sessionId: sid },
	).result();
	assert.equal(r1.stopReason, "stop");
	assert.equal(r1.usage.input, 120);
	assert.equal(r1.usage.output, 45);
	assert.equal(r1.usage.cacheRead, 30);
	assert.equal(r1.usage.cacheWrite, 15);
	assert.equal(r1.usage.totalTokens, 210);

	// Turn 2 (reusing warm idle session): usage omitted -> zeros stay untouched
	delete process.env.FAKE_ACP_UPDATE_USAGE_JSON;
	delete process.env.FAKE_ACP_PROMPT_USAGE_JSON;
	const u2 = { role: "user" as const, content: "Turn 2 without usage", timestamp: 2 };
	const r2 = await streamFn(
		model,
		normalizeContext({ systemPrompt: "Sys", messages: [u1, r1, u2], tools: [] }),
		{ sessionId: sid },
	).result();
	assert.equal(r2.stopReason, "stop");
	assert.equal(r2.usage.input, 0);
	assert.equal(r2.usage.output, 0);
	assert.equal(r2.usage.cacheRead, 0);
	assert.equal(r2.usage.cacheWrite, 0);
	assert.equal(r2.usage.totalTokens, 0);

	const entries = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { type: string; method?: string });
	assert.equal(entries.filter((e) => e.type === "request" && e.method === "session/new").length, 1, "must reuse single ACP session");
	assert.equal(entries.filter((e) => e.type === "request" && e.method === "session/prompt").length, 2);
	findRun(`session:${sid}`)?.close();
});

test("unscoped requests get unique anon keys, MAX_RUNS rejects 7th active run, and close() aborts session/new via initSignal", async () => {
	const dir = makeTempDir("agy-capacity-");
	const logPath = path.join(dir, "acp-cap.log");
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

	const streamFn = streamAntigravity(() => false);
	const model = discovered[0] as Model<Api>;

	// 1. Two unscoped requests with identical opening text must not clobber each other
	const identicalPrompt = "Identical opening learner prompt that must not collide across anonymous callers";
	const [resA, resB] = await Promise.all([
		streamFn(model, normalizeContext({ systemPrompt: "Sys", messages: [{ role: "user", content: identicalPrompt, timestamp: 1 }], tools: [] })).result(),
		streamFn(model, normalizeContext({ systemPrompt: "Sys", messages: [{ role: "user", content: identicalPrompt, timestamp: 1 }], tools: [] })).result(),
	]);
	assert.equal(resA.stopReason, "stop");
	assert.equal(resB.stopReason, "stop");
	closeAntigravityRuns();

	// 2. Enforce MAX_RUNS (6): 7th concurrent active run must reject with capacity error
	const activeRuns: AntigravityRun[] = [];
	for (let i = 0; i < 6; i++) {
		const r = createRun({ key: `active-${i}`, signature: `sig-${i}`, tools: [], idleMs: RUN_IDLE_TIMEOUT_MS });
		r.attach(new StepWriter(model), [{ role: "user", content: `msg ${i}`, timestamp: i }], false);
		activeRuns.push(r);
	}
	assert.throws(
		() => createRun({ key: "active-7", signature: "sig-7", tools: [], idleMs: RUN_IDLE_TIMEOUT_MS }),
		/maximum concurrent active runs \(6\)/i,
	);
	const rejectedStreamResult = await streamFn(
		model,
		normalizeContext({ systemPrompt: "Sys", messages: [{ role: "user", content: "7th caller", timestamp: 9 }], tools: [] }),
		{ sessionId: "active-7-stream" },
	).result();
	assert.equal(rejectedStreamResult.stopReason, "error");
	assert.match(rejectedStreamResult.errorMessage ?? "", /maximum concurrent active runs/i);
	for (const r of activeRuns) r.close();

	// 3. Closing/replacing a run during session/new immediately aborts child init via run.initSignal
	process.env.FAKE_ACP_SESSION_NEW_DELAY_MS = "5000";
	const runInit = createRun({ key: "init-abort-run", signature: "sig-init", tools: [], idleMs: RUN_IDLE_TIMEOUT_MS });
	const initPromise = openAntigravitySession(runInit, { binary, model });
	setTimeout(() => runInit.close(), 30);
	await assert.rejects(initPromise, /cancelled/);
});

test("renderTranscript drops orphan toolResults and failed-turn results even when toolCallId is reused later", () => {
	const messages = [
		{ role: "user" as const, content: "Start" },
		// Orphan toolResult with no preceding assistant toolCall
		{
			role: "toolResult" as const,
			toolCallId: "orphan-1",
			toolName: "lookup",
			content: [{ type: "text" as const, text: "ORPHAN-NO-CALL" }],
			isError: false,
		},
		// Earlier failed turn with id "reused-id"
		{
			role: "assistant" as const,
			stopReason: "aborted" as const,
			content: [
				{ type: "text" as const, text: "FAILED-TURN-TEXT" },
				{ type: "toolCall" as const, id: "reused-id", name: "lookup", arguments: { q: "bad" } },
			],
		},
		{
			role: "toolResult" as const,
			toolCallId: "reused-id",
			toolName: "lookup",
			content: [{ type: "text" as const, text: "FAILED-REUSED-RESULT" }],
			isError: true,
		},
		// Later valid turn reusing the exact same id "reused-id"
		{
			role: "assistant" as const,
			stopReason: "toolUse" as const,
			content: [
				{ type: "toolCall" as const, id: "reused-id", name: "lookup", arguments: { q: "good" } },
			],
		},
		{
			role: "toolResult" as const,
			toolCallId: "reused-id",
			toolName: "lookup",
			content: [{ type: "text" as const, text: "VALID-REUSED-RESULT" }],
			isError: false,
		},
		// Mismatched toolName for valid call id (no unconsumed call matches both id & name)
		{
			role: "toolResult" as const,
			toolCallId: "reused-id",
			toolName: "quiz",
			content: [{ type: "text" as const, text: "WRONG-NAME-RESULT" }],
			isError: false,
		},
		{ role: "user" as const, content: "Continue" },
	];

	const blocks = renderTranscript(messages as never, { images: true });
	const joined = blocks.map((b) => (b.type === "text" ? b.text : "")).join("\n");
	assert.equal(joined.includes("ORPHAN-NO-CALL"), false);
	assert.equal(joined.includes("FAILED-TURN-TEXT"), false);
	assert.equal(joined.includes("FAILED-REUSED-RESULT"), false);
	assert.equal(joined.includes("WRONG-NAME-RESULT"), false);
	assert.match(joined, /VALID-REUSED-RESULT/);
});

test("createStdoutJsonLineFilter passes valid JSON-RPC frames containing AUTH_URL_MARKER through intact", async () => {
	const captured: string[] = [];
	const filter = createStdoutJsonLineFilter((v) => captured.push(v.url));
	const writer = filter.writable.getWriter();
	const reader = filter.readable.getReader();
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();

	const jsonNotification = JSON.stringify({
		jsonrpc: "2.0",
		method: "session/update",
		params: {
			sessionId: "s1",
			update: {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `Marker example: ${AUTH_URL_MARKER}abc123` },
			},
		},
	});

	void (async () => {
		await writer.write(encoder.encode(`${jsonNotification}\n`));
		await writer.close();
	})();

	let forwarded = "";
	for (;;) {
		const next = await reader.read();
		if (next.done) break;
		forwarded += decoder.decode(next.value, { stream: true });
	}
	assert.equal(forwarded.trim(), jsonNotification);
	assert.equal(captured.length, 0, "valid JSON-RPC frame must not be intercepted as auth URL chatter");
});

test("resolveAntigravitySpawnCommand executes binary.path directly in production/default mode without .mjs NODE_ENV branch", () => {
	configureAntigravitySpawnForTest(null);
	const mjsBinary = { path: FIXTURE, kind: "cli" as const };
	assert.deepEqual(resolveAntigravitySpawnCommand(mjsBinary, ["acp"]), {
		command: FIXTURE,
		args: ["acp"],
	});
});
