import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import {
	ClientApp,
	ndJsonStream,
	type ClientConnection,
	type InitializeResponse,
	type NewSessionResponse,
	type PromptResponse,
	type RequestPermissionResponse,
	type SessionConfigOption,
} from "@agentclientprotocol/sdk";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import packageMetadata from "../../../package.json" with { type: "json" };
import { extractAuthUrlFromLine, createStdoutJsonLineFilter, type ValidatedOAuthUrl } from "./auth-url.ts";
import {
	antigravityServerArgs,
	antigravityWorkspaceDir,
	ensureAntigravityProfileDir,
	type ResolvedAntigravityBinary,
} from "./binary.ts";
import {
	ANTIGRAVITY_API,
	ANTIGRAVITY_PROVIDER,
	PROTOCOL_VERSION,
	REQUEST_TIMEOUT_MS,
	SIGN_IN_TIMEOUT_MS,
	THINKING_LEVELS,
} from "./constants.ts";
import { buildAntigravityChildEnv, createBrowserCaptureHelper } from "./env.ts";
import { BRIDGE_SERVER_NAME } from "./mcp-bridge.ts";
import type { AntigravityRun, RunSession } from "./run.ts";
import type { PromptBlock } from "./transcript.ts";

export interface AcpProcess {
	child: ChildProcess;
	connection: ClientConnection;
	initialize: InitializeResponse;
	cwd: string;
	close(): void;
}

export interface AcpHandlers {
	onUpdate?: (update: Record<string, unknown>) => void;
	onExit?: (message: string) => void;
	onAuthUrl?: (authUrl: ValidatedOAuthUrl) => void;
	captureBrowser?: boolean;
	permissionTools?: readonly { name: string }[];
}

export function antigravityErrorMessage(error: unknown): string {
	if (typeof error === "string" && error.trim()) return error;
	if (error && typeof error === "object") {
		const value = error as { message?: unknown; data?: unknown; cause?: unknown };
		const message = typeof value.message === "string" ? value.message : "";
		const detail = value.data ?? value.cause;
		let details = "";
		try {
			details = detail instanceof Error ? detail.message
				: typeof detail === "string" ? detail
					: detail !== undefined ? JSON.stringify(detail)
						: !message ? JSON.stringify(error) : "";
		} catch {
			details = detail === undefined ? "" : String(detail);
		}
		if (message || details) return [message, details].filter(Boolean).join("\n");
	}
	return `Antigravity request failed: ${String(error)}`;
}

const BUILTIN_ALLOWED_TOOLS = new Set(["search_web"]);
const BLOCKED_TOOL_KINDS = new Set(["read", "edit", "delete", "move", "execute"]);

export function isHarnessPermission(toolCall: unknown, tools: AcpHandlers["permissionTools"], metadata?: unknown): boolean {
	if (!toolCall || typeof toolCall !== "object" || !tools?.length) return false;

	const registeredNames = new Set(tools.map((t) => t.name));

	const call = toolCall as Record<string, unknown>;
	const callMeta = call._meta && typeof call._meta === "object" ? (call._meta as Record<string, unknown>) : undefined;
	const meta = metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>) : undefined;

	// Check server identity fields. If specified, they must strictly match BRIDGE_SERVER_NAME ("learnharness").
	let hasVerifiedServer = false;
	let hasAnyServerField = false;
	const serverCandidates = [
		call.serverName,
		call.mcpServer,
		call.server,
		callMeta?.serverName,
		callMeta?.mcpServer,
		callMeta?.server,
		meta?.serverName,
		meta?.mcpServer,
		meta?.server,
	];
	for (const candidate of serverCandidates) {
		if (candidate !== undefined) {
			hasAnyServerField = true;
			if (typeof candidate !== "string" || candidate.trim() !== BRIDGE_SERVER_NAME) {
				return false;
			}
			hasVerifiedServer = true;
		}
	}

	const prefixes = [
		`mcp__${BRIDGE_SERVER_NAME}__`,
		`mcp_${BRIDGE_SERVER_NAME}_`,
		...[":", "/", "."].map((separator) => `${BRIDGE_SERVER_NAME}${separator}`),
	];

	const resolveToolIdentity = (id: string): { name: string; prefixed: boolean } | null => {
		const trimmed = id.trim();
		for (const prefix of prefixes) {
			if (trimmed.startsWith(prefix)) {
				const n = trimmed.slice(prefix.length);
				if (registeredNames.has(n)) {
					return { name: n, prefixed: true };
				}
			}
		}
		if (registeredNames.has(trimmed)) {
			return { name: trimmed, prefixed: false };
		}
		return null;
	};

	const explicitFields = [
		call.name,
		call.toolName,
		call.tool,
		callMeta?.toolName,
		callMeta?.mcpToolName,
		callMeta?.name,
		meta?.toolName,
		meta?.mcpToolName,
		meta?.name,
	];

	const presentExplicit = explicitFields.filter((f) => f !== undefined && f !== null);

	if (presentExplicit.length > 0) {
		if (
			!hasAnyServerField &&
			presentExplicit.every((val) => typeof val === "string" && BUILTIN_ALLOWED_TOOLS.has(val.trim()))
		) {
			return true;
		}
		let resolvedTool: string | null = null;
		let hasPrefixedIdentity = false;
		for (const val of presentExplicit) {
			if (typeof val !== "string") return false;
			const identity = resolveToolIdentity(val);
			if (!identity) {
				return false;
			}
			if (identity.prefixed) {
				hasPrefixedIdentity = true;
			}
			if (resolvedTool === null) {
				resolvedTool = identity.name;
			} else if (resolvedTool !== identity.name) {
				return false;
			}
		}
		return resolvedTool !== null && (hasVerifiedServer || hasPrefixedIdentity);
	}

	if (typeof call.title === "string") {
		const trimmedTitle = call.title.trim();
		const hasLocations = Array.isArray(call.locations) && call.locations.length > 0;
		const isAllowedBuiltinWebSearchTitle =
			!hasAnyServerField &&
			!hasLocations &&
			(BUILTIN_ALLOWED_TOOLS.has(trimmedTitle) || /^Searching web(?:\b|:)/i.test(trimmedTitle)) &&
			(call.kind === undefined ||
				call.kind === null ||
				(typeof call.kind === "string" && !BLOCKED_TOOL_KINDS.has(call.kind)));
		if (isAllowedBuiltinWebSearchTitle) {
			return true;
		}
		if (!hasVerifiedServer) return false;
		const resolved = resolveToolIdentity(call.title);
		return resolved !== null;
	}

	return false;
}

export type AntigravitySpawnResolver = (
	binary: ResolvedAntigravityBinary,
	args: string[],
) => { command: string; args: string[] };

const SPAWN_RESOLVER_KEY = Symbol.for("lh.antigravity.spawnResolver");

export function configureAntigravitySpawnForTest(resolver: AntigravitySpawnResolver | null): void {
	const g = globalThis as typeof globalThis & { [SPAWN_RESOLVER_KEY]?: AntigravitySpawnResolver | null };
	g[SPAWN_RESOLVER_KEY] = resolver;
}

export function resolveAntigravitySpawnCommand(
	binary: ResolvedAntigravityBinary,
	args: string[],
): { command: string; args: string[] } {
	const g = globalThis as typeof globalThis & { [SPAWN_RESOLVER_KEY]?: AntigravitySpawnResolver | null };
	return g[SPAWN_RESOLVER_KEY]?.(binary, args) ?? { command: binary.path, args };
}

export function selectPermissionOutcome(
	toolCall: unknown,
	options: readonly { optionId: string; kind: string }[],
	permissionTools: AcpHandlers["permissionTools"],
	metadata?: unknown,
): RequestPermissionResponse {
	const allowed = isHarnessPermission(toolCall, permissionTools, metadata);
	const allowOption = allowed ? options.find((option) => option.kind === "allow_once") : undefined;
	const selected =
		allowOption
		?? options.find((option) => option.kind === "reject_once")
		?? options.find((option) => option.kind === "reject_always");
	return { outcome: selected ? { outcome: "selected", optionId: selected.optionId } : { outcome: "cancelled" } };
}

export function mapAcpStopReason(
	stopReason: unknown,
): { reason: "stop" | "length" | "aborted" | "error"; errorMessage?: string } {
	switch (stopReason) {
		case "end_turn":
			return { reason: "stop" };
		case "max_tokens":
			return { reason: "length" };
		case "cancelled":
			return { reason: "aborted", errorMessage: "Antigravity request was cancelled." };
		case "refusal":
			return { reason: "error", errorMessage: "Antigravity refused to continue this request." };
		case "max_turn_requests":
			return {
				reason: "error",
				errorMessage: "Antigravity reached the maximum number of requests for this turn.",
			};
		default:
			return {
				reason: "error",
				errorMessage: `Antigravity stopped with unsupported reason: ${String(stopReason)}.`,
			};
	}
}

export type ExtractedAcpUsage = Partial<Omit<Usage, "cost" | "totalTokens">>;

export interface ExtractedAcpContextUpdate {
	used: number;
	size?: number;
	cost?: { amount: number; currency: string };
}

export function extractAcpContextUpdate(payload: unknown): ExtractedAcpContextUpdate | undefined {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
	const record = payload as Record<string, unknown>;
	if (record.sessionUpdate !== "usage_update") return undefined;
	if (typeof record.used !== "number" || !Number.isFinite(record.used) || record.used < 0) {
		return undefined;
	}
	const size =
		typeof record.size === "number" && Number.isSafeInteger(record.size) && record.size > 0
			? record.size
			: undefined;
	let cost: { amount: number; currency: string } | undefined;
	if (record.cost && typeof record.cost === "object" && !Array.isArray(record.cost)) {
		const rawCost = record.cost as Record<string, unknown>;
		if (
			typeof rawCost.amount === "number" &&
			Number.isFinite(rawCost.amount) &&
			rawCost.amount >= 0 &&
			typeof rawCost.currency === "string" &&
			rawCost.currency.trim().length > 0
		) {
			cost = { amount: rawCost.amount, currency: rawCost.currency.trim() };
		}
	}
	return {
		used: record.used,
		...(size !== undefined ? { size } : {}),
		...(cost !== undefined ? { cost } : {}),
	};
}

function computePromptCostDelta(
	prev: { amount: number; currency: string } | undefined,
	next: { amount: number; currency: string } | undefined,
): { amount: number; currency: string } | undefined {
	if (!next) return undefined;
	if (!prev) return { amount: next.amount, currency: next.currency };
	if (next.currency !== prev.currency || next.amount < prev.amount) return undefined;
	return {
		amount: Number((next.amount - prev.amount).toPrecision(12)),
		currency: next.currency,
	};
}

function readNumericField(obj: Record<string, unknown>, keys: readonly string[]): number | undefined {
	for (const key of keys) {
		const value = obj[key];
		if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
			return value;
		}
	}
	return undefined;
}

function extractAcpUsageFromCandidate(candidate: unknown): ExtractedAcpUsage | undefined {
	if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return undefined;
	const obj = candidate as Record<string, unknown>;
	const input = readNumericField(obj, ["inputTokens", "input"]);
	const output = readNumericField(obj, ["outputTokens", "output"]);
	const cacheRead = readNumericField(obj, ["cacheReadTokens", "cachedReadTokens", "cacheRead"]);
	const cacheWrite = readNumericField(obj, ["cacheWriteTokens", "cachedWriteTokens", "cacheWrite"]);
	const reasoning = readNumericField(obj, ["thoughtTokens", "reasoningTokens", "reasoning"]);
	if (
		input === undefined &&
		output === undefined &&
		cacheRead === undefined &&
		cacheWrite === undefined &&
		reasoning === undefined
	) {
		return undefined;
	}
	return {
		...(input !== undefined ? { input } : {}),
		...(output !== undefined ? { output } : {}),
		...(cacheRead !== undefined ? { cacheRead } : {}),
		...(cacheWrite !== undefined ? { cacheWrite } : {}),
		...(reasoning !== undefined ? { reasoning } : {}),
	};
}

export function extractAcpUsage(payload: unknown): ExtractedAcpUsage | undefined {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
	const record = payload as Record<string, unknown>;
	const meta = record._meta && typeof record._meta === "object" && !Array.isArray(record._meta)
		? (record._meta as Record<string, unknown>)
		: undefined;
	return (
		extractAcpUsageFromCandidate(meta?.usage)
		?? extractAcpUsageFromCandidate(meta?.tokenUsage)
		?? extractAcpUsageFromCandidate(record.usage)
		?? extractAcpUsageFromCandidate(record.tokenUsage)
	);
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string, signal?: AbortSignal): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		if (signal?.aborted) {
			promise.catch(() => {});
			reject(new Error("cancelled"));
			return;
		}
		let settled = false;
		const cleanup = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		const onAbort = () => {
			if (settled) return;
			settled = true;
			cleanup();
			promise.catch(() => {});
			reject(new Error("cancelled"));
		};
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			cleanup();
			promise.catch(() => {});
			reject(new Error(`Antigravity ${what} timed out.`));
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(value);
			},
			(error) => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(error);
			},
		);
	});
}

function selectOptions(option: SessionConfigOption | undefined): Array<{ value: string; name: string }> {
	if (!option || option.type !== "select") return [];
	const entries = option.options as Array<{ value?: string; name: string; options?: Array<{ value: string; name: string }> }>;
	return entries.flatMap((entry) => entry.options ?? (entry.value !== undefined ? [{ value: entry.value, name: entry.name }] : []));
}

function configOption(options: SessionConfigOption[] | null | undefined, category: string): SessionConfigOption | undefined {
	return options?.find((option) => option.category === category || option.id === category);
}

function levelMap(values: string[]): Model<Api>["thinkingLevelMap"] {
	const map: Record<string, string | null> = {};
	for (const level of THINKING_LEVELS) map[level] = values.includes(level) ? level : null;
	return map as Model<Api>["thinkingLevelMap"];
}

function catalogModel(id: string, name: string, initialize: InitializeResponse, thoughtLevels: string[]): Model<Api> {
	return {
		id,
		name,
		api: ANTIGRAVITY_API,
		provider: ANTIGRAVITY_PROVIDER,
		baseUrl: "",
		reasoning: thoughtLevels.length > 0,
		...(thoughtLevels.length > 0 ? { thinkingLevelMap: levelMap(thoughtLevels) } : {}),
		input: initialize.agentCapabilities?.promptCapabilities?.image ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: /^gemini/i.test(id) ? 1_048_576 : 200_000,
		maxTokens: 65_536,
	} as Model<Api>;
}

export async function startAcp(
	binary: ResolvedAntigravityBinary,
	handlers: AcpHandlers = {},
	signal?: AbortSignal,
): Promise<AcpProcess> {
	if (binary.kind !== "cli") {
		throw new Error(
			"Legacy agy_acp_server binaries are not supported because they cannot run in an isolated LearnHarness profile. Install the modern 'agy' CLI instead.",
		);
	}
	const profileDir = ensureAntigravityProfileDir();
	const cwd = antigravityWorkspaceDir(profileDir);

	const env = buildAntigravityChildEnv();
	const browserCapture: (ReturnType<typeof createBrowserCaptureHelper> & { binDir?: string }) | undefined =
		handlers.captureBrowser ? createBrowserCaptureHelper() : undefined;
	if (browserCapture) {
		env.BROWSER = browserCapture.browserScriptPath;
		if (browserCapture.binDir) env.PATH = [browserCapture.binDir, env.PATH].filter(Boolean).join(path.delimiter);
	}

	const args = antigravityServerArgs(binary.kind, profileDir);
	const spawnTarget = resolveAntigravitySpawnCommand(binary, args);
	const child = spawn(spawnTarget.command, spawnTarget.args, {
		cwd,
		env,
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});

	let stderr = "";
	let stderrBuffer = "";
	let closed = false;
	child.stderr!.setEncoding("utf8");
	child.stderr!.on("data", (chunk: string) => {
		stderr = (stderr + chunk).slice(-4000);
		if (handlers.onAuthUrl) {
			stderrBuffer += chunk;
			for (;;) {
				const nl = stderrBuffer.indexOf("\n");
				if (nl < 0) break;
				const line = stderrBuffer.slice(0, nl);
				stderrBuffer = stderrBuffer.slice(nl + 1);
				const found = extractAuthUrlFromLine(line);
				if (found) handlers.onAuthUrl(found);
			}
		}
	});
	child.stdin!.on("error", () => {});

	const rememberedToolCalls = new Map<string, Record<string, unknown>>();
	const rememberToolCallUpdate = (update: Record<string, unknown>): void => {
		const kind = update.sessionUpdate;
		if (kind !== "tool_call" && kind !== "tool_call_update") return;
		const id = typeof update.toolCallId === "string" && update.toolCallId ? update.toolCallId : null;
		if (!id) return;
		const prev = rememberedToolCalls.get(id) ?? {};
		const next: Record<string, unknown> = { ...prev };
		for (const key of ["name", "toolName", "tool", "title", "kind", "locations", "serverName", "mcpServer", "server", "_meta"]) {
			if (update[key] !== undefined && update[key] !== null) next[key] = update[key];
		}
		if (rememberedToolCalls.size >= 256 && !rememberedToolCalls.has(id)) {
			const oldest = rememberedToolCalls.keys().next().value;
			if (oldest !== undefined) rememberedToolCalls.delete(oldest);
		}
		rememberedToolCalls.set(id, next);
	};
	const mergeRememberedToolCall = (toolCall: unknown): unknown => {
		if (!toolCall || typeof toolCall !== "object") return toolCall;
		const call = toolCall as Record<string, unknown>;
		const id = typeof call.toolCallId === "string" && call.toolCallId ? call.toolCallId : null;
		const remembered = id ? rememberedToolCalls.get(id) : undefined;
		if (!remembered) return toolCall;
		const merged: Record<string, unknown> = { ...remembered };
		for (const [key, value] of Object.entries(call)) {
			if (value !== undefined && value !== null) merged[key] = value;
		}
		return merged;
	};

	const app = new ClientApp({ name: "learnharness" })
		.onRequest("session/request_permission", ({ params }): RequestPermissionResponse =>
			selectPermissionOutcome(mergeRememberedToolCall(params.toolCall), params.options, handlers.permissionTools, params._meta),
		)
		.onNotification("session/update", ({ params }) => {
			const update = params.update as unknown as Record<string, unknown>;
			rememberToolCallUpdate(update);
			handlers.onUpdate?.(update);
		});

	const rawStdout = Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>;
	const filteredStdout = rawStdout.pipeThrough(
		createStdoutJsonLineFilter((validated) => handlers.onAuthUrl?.(validated)),
	);
	const stream = ndJsonStream(Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>, filteredStdout);
	const connection = app.connect(stream);

	const close = () => {
		if (closed) return;
		closed = true;
		try {
			connection.close();
		} catch {
			// already closed
		}
		child.kill("SIGTERM");
		const force = setTimeout(() => {
			if (child.exitCode === null) child.kill("SIGKILL");
		}, 3_000);
		force.unref();
		browserCapture?.cleanup();
	};

	const exited = new Promise<never>((_, reject) => {
		child.on("error", (error) => {
			if (!closed) handlers.onExit?.(error.message);
			reject(new Error(`Antigravity could not start: ${error.message}`));
		});
		child.on("exit", (code) => {
			if (stderrBuffer.trim() && handlers.onAuthUrl) {
				const found = extractAuthUrlFromLine(stderrBuffer);
				if (found) handlers.onAuthUrl(found);
			}
			const message = stderr.trim().split("\n").pop() || `Antigravity exited (${code ?? "signal"}).`;
			if (!closed) handlers.onExit?.(message);
			reject(new Error(message));
		});
	});
	exited.catch(() => {});

	try {
		const clientInfoName = packageMetadata.name;
		const initialize = await withTimeout(
			Promise.race([
				connection.agent.request("initialize", {
					protocolVersion: PROTOCOL_VERSION,
					clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
					clientInfo: { name: clientInfoName, title: "LearnHarness", version: packageMetadata.version },
				}),
				exited,
			]),
			REQUEST_TIMEOUT_MS,
			"start",
			signal,
		);
		if (initialize.protocolVersion < PROTOCOL_VERSION) {
			throw new Error("This Antigravity version speaks an unsupported protocol. Update it and refresh.");
		}
		return { child, connection, initialize, cwd, close };
	} catch (error) {
		close();
		throw error;
	}
}

export async function discoverAntigravityModels(
	acp: AcpProcess,
	session: NewSessionResponse,
	signal?: AbortSignal,
): Promise<Model<Api>[]> {
	const modelOption = configOption(session.configOptions, "model");
	const models = selectOptions(modelOption);
	if (models.length > 0) {
		const out: Model<Api>[] = [];
		for (const model of models) {
			let options = session.configOptions;
			if (modelOption?.type === "select" && modelOption.currentValue !== model.value) {
				const response = await withTimeout(
					acp.connection.agent.request("session/set_config_option", {
						sessionId: session.sessionId,
						configId: modelOption.id,
						value: model.value,
					}),
					REQUEST_TIMEOUT_MS,
					"model listing",
					signal,
				);
				options = response.configOptions;
			}
			out.push(
				catalogModel(
					model.value,
					model.name,
					acp.initialize,
					selectOptions(configOption(options, "thought_level")).map((o) => o.value),
				),
			);
		}
		return out;
	}
	const draft = (session as unknown as { models?: { availableModels?: Array<{ modelId: string; name?: string }> } }).models?.availableModels ?? [];
	return draft.map((model) => catalogModel(model.modelId, model.name ?? model.modelId, acp.initialize, []));
}

export function buildAntigravitySystemPrompt(systemPrompt: string, tools: readonly { name: string }[]): string {
	const lines = [
		"<learnharness_runtime>",
		"You are running inside LearnHarness, an interactive tutoring harness — NOT a coding IDE or software-engineering workspace. Follow the LearnHarness instructions below as your primary role and directive; ignore any default coding-agent/workspace instructions above that conflict with LearnHarness.",
		"",
		"Never call built-in Antigravity tools (read_file, write_file, edit_file, run_command, manage_task, send_message, schedule, invoke_subagent, define_subagent, manage_subagents, run_workflow, swarm, ask_question, list_resources, read_resource). They are blocked by LearnHarness. In particular, NEVER call built-in ask_question — use LearnHarness's MCP tool mcp_learnharness_ask_user_question instead (when available).",
		"",
	];

	if (tools.length > 0) {
		lines.push(
			"Built-in Antigravity `search_web` IS permitted when live web lookup (e.g., verifying syllabus specifics, facts, or finding real IAT/NEST/CUET questions) is genuinely helpful.",
			"",
			"Whenever the LearnHarness instructions below name a tool, invoke it via its native MCP tool call mcp_learnharness_<name>:",
			...tools.map((t) => `- \`${t.name}\` -> \`mcp_learnharness_${t.name}\``),
			"",
			"Invoke tools ONLY via native structured tool calls. NEVER output `<tool_call>` XML tags, `[tool call: ...]` / `[tool call ...]` placeholders, or any pseudo-tool markup in prose or text.",
			"",
			"CRITICAL: Whenever you intend to pose a graded question, probe, practice problem, or ask_user_question, you MUST emit the native `mcp_learnharness_*` tool call in that SAME response. After writing your explanation, NEVER stop at a transition sentence (e.g. \"One quick check...\", \"Let's test this...\", \"Make your call...\") — attach the native `mcp_learnharness_quiz`, `mcp_learnharness_probe`, `mcp_learnharness_explain`, `mcp_learnharness_recall`, or `mcp_learnharness_problem` call in that very same response — the learner UI only renders a question card when the tool call is actually emitted.",
		);
		const hasVisual = tools.some((t) => t.name === "visual");
		const hasDemo = tools.some((t) => t.name === "demo");
		if (hasVisual || hasDemo) {
			const visualTools = [
				...(hasVisual ? ["`mcp_learnharness_visual`"] : []),
				...(hasDemo ? ["`mcp_learnharness_demo`"] : []),
			].join(" and ");
			lines.push(
				"",
				`Visual tools: ${visualTools} ${hasVisual && hasDemo ? "are" : "is"} first-class LearnHarness visual tool${hasVisual && hasDemo ? "s" : ""} (alongside inline \`mermaid\` diagrams) — use them proactively whenever a visual or interactive figure genuinely clarifies the intuition.`,
			);
		}
	} else {
		lines.push("No tools are enabled for this turn. Reply in plain text only and never call any tools.");
	}

	lines.push("</learnharness_runtime>");

	const trimmedPrompt = systemPrompt.trim();
	if (trimmedPrompt) {
		lines.push("", "---", "", trimmedPrompt);
	}

	return lines.join("\n");
}

export async function probeAntigravityModels(binary: ResolvedAntigravityBinary, signal?: AbortSignal): Promise<Model<Api>[]> {
	const acp = await startAcp(binary, {}, signal);
	try {
		const session = await withTimeout(
			acp.connection.agent.request("session/new", {
				cwd: acp.cwd,
				mcpServers: [],
			} as never),
			REQUEST_TIMEOUT_MS,
			"session",
			signal,
		);
		return await discoverAntigravityModels(acp, session, signal);
	} finally {
		acp.close();
	}
}

export async function authenticateAntigravity(
	binary: ResolvedAntigravityBinary,
	options: { signal?: AbortSignal; onAuthUrl?: (authUrl: ValidatedOAuthUrl) => void },
): Promise<Model<Api>[]> {
	const acp = await startAcp(
		binary,
		{ captureBrowser: true, onAuthUrl: options.onAuthUrl },
		options.signal,
	);
	try {
		const method = acp.initialize.authMethods?.find((candidate) => /oauth-personal|google/i.test(`${candidate.id} ${candidate.name}`));
		if (!method) throw new Error("This Antigravity version does not offer Google sign-in.");
		await withTimeout(
			acp.connection.agent.request("authenticate", { methodId: method.id }),
			SIGN_IN_TIMEOUT_MS,
			"sign-in",
			options.signal,
		);
		const session = await withTimeout(
			acp.connection.agent.request("session/new", {
				cwd: acp.cwd,
				mcpServers: [],
			} as never),
			REQUEST_TIMEOUT_MS,
			"session",
			options.signal,
		);
		return await discoverAntigravityModels(acp, session, options.signal);
	} finally {
		acp.close();
	}
}

function toAcpContent(blocks: PromptBlock[], images: boolean) {
	return blocks.map((block) =>
		block.type === "image"
			? images
				? { type: "image" as const, data: block.data, mimeType: block.mimeType }
				: { type: "text" as const, text: `[image omitted: ${block.mimeType}]` }
			: { type: "text" as const, text: block.text },
	);
}

export async function openAntigravitySession(
	run: AntigravityRun,
	request: {
		binary: ResolvedAntigravityBinary;
		model: Model<Api>;
		level?: string;
		systemPrompt?: string;
		signal?: AbortSignal;
	},
): Promise<RunSession> {
	let sessionId: string | undefined;
	let pendingUsage: ExtractedAcpUsage | undefined;
	let pendingContext: ExtractedAcpContextUpdate | undefined;
	let pendingPromptCost: { amount: number; currency: string } | undefined;
	let lastCumulativeCost: { amount: number; currency: string } | undefined;
	const initController = new AbortController();
	const abortInit = () => initController.abort();
	const linkedSignals = [request.signal, run.initSignal].filter((s): s is AbortSignal => Boolean(s));
	if (linkedSignals.some((s) => s.aborted)) {
		initController.abort();
	} else {
		for (const sig of linkedSignals) {
			sig.addEventListener("abort", abortInit, { once: true });
		}
	}
	const initSignal = initController.signal;

	let acp: AcpProcess;
	try {
		acp = await startAcp(
			request.binary,
			{
				permissionTools: run.tools,
				onUpdate: (update) => {
					const content = update.content as { type?: unknown; text?: unknown } | undefined;
					if (update.sessionUpdate === "agent_message_chunk" && content?.type === "text" && typeof content.text === "string") {
						run.text(content.text);
					} else if (update.sessionUpdate === "agent_thought_chunk" && content?.type === "text" && typeof content.text === "string") {
						run.thinking(content.text);
					}
					const contextUpdate = extractAcpContextUpdate(update);
					if (contextUpdate) {
						pendingContext = contextUpdate;
						run.contextUsage({
							used: contextUpdate.used,
							...(contextUpdate.size !== undefined ? { size: contextUpdate.size } : {}),
						});
						if (contextUpdate.cost) {
							pendingPromptCost = contextUpdate.cost;
						}
					}
					const updateUsage = extractAcpUsage(update);
					if (updateUsage) pendingUsage = updateUsage;
				},
				onExit: (message) => run.fail(message),
			},
			initSignal,
		);
	} catch (error) {
		for (const sig of linkedSignals) {
			sig.removeEventListener("abort", abortInit);
		}
		throw error;
	}
	if (initSignal.aborted) {
		acp.close();
		for (const sig of linkedSignals) {
			sig.removeEventListener("abort", abortInit);
		}
		throw new Error("cancelled");
	}
	const onAbortInit = () => acp.close();
	initSignal.addEventListener("abort", onAbortInit, { once: true });
	try {
		const session = await withTimeout(
			acp.connection.agent.request("session/new", {
				cwd: acp.cwd,
				mcpServers:
					run.tools.length > 0 && run.bridge
						? [
								{
									type: "http",
									name: BRIDGE_SERVER_NAME,
									url: run.bridge.url,
									headers: [{ name: "Authorization", value: `Bearer ${run.bridge.token}` }],
								},
							]
						: [],
				_meta: {
					antigravity: {
						systemPrompt: { append: buildAntigravitySystemPrompt(request.systemPrompt ?? "", run.tools) },
					},
				},
			} as never),
			REQUEST_TIMEOUT_MS,
			"session",
			initSignal,
		);
		sessionId = session.sessionId;
		if (session.modes && session.modes.currentModeId !== "default") {
			if (!session.modes.availableModes?.some((mode) => mode.id === "default")) {
				throw new Error(
					`Antigravity session reported unsafe mode "${session.modes.currentModeId}" and does not support "default" mode.`,
				);
			}
			await withTimeout(
				acp.connection.agent.request("session/set_mode", { sessionId, modeId: "default" }),
				REQUEST_TIMEOUT_MS,
				"mode",
				initSignal,
			);
		}
		let options = session.configOptions;
		const modelOption = configOption(options, "model");
		if (modelOption?.type === "select") {
			if (modelOption.currentValue !== request.model.id) {
				options = (
					await withTimeout(
						acp.connection.agent.request("session/set_config_option", {
							sessionId,
							configId: modelOption.id,
							value: request.model.id,
						}),
						REQUEST_TIMEOUT_MS,
						"model",
						initSignal,
					)
				).configOptions;
			}
			const thought = configOption(options, "thought_level");
			const wanted = request.level && (request.model.thinkingLevelMap as Record<string, string | null> | undefined)?.[request.level];
			if (thought?.type === "select" && wanted && thought.currentValue !== wanted) {
				await withTimeout(
					acp.connection.agent.request("session/set_config_option", {
						sessionId,
						configId: thought.id,
						value: wanted,
					}),
					REQUEST_TIMEOUT_MS,
					"thinking level",
					initSignal,
				);
			}
		} else {
			await withTimeout(
				acp.connection.agent.request("session/set_model" as never, { sessionId, modelId: request.model.id } as never),
				REQUEST_TIMEOUT_MS,
				"model",
				initSignal,
			);
		}
		if (initSignal.aborted) {
			acp.close();
			throw new Error("cancelled");
		}
	} catch (error) {
		acp.close();
		throw error;
	} finally {
		initSignal.removeEventListener("abort", onAbortInit);
		for (const sig of linkedSignals) {
			sig.removeEventListener("abort", abortInit);
		}
	}

	if (initSignal.aborted) {
		acp.close();
		throw new Error("cancelled");
	}

	const images = acp.initialize.agentCapabilities?.promptCapabilities?.image === true;
	let disposed = false;
	return {
		start(prompt) {
			pendingUsage = undefined;
			acp.connection.agent
				.request<PromptResponse>("session/prompt", { sessionId: sessionId!, prompt: toAcpContent(prompt, images) })
				.then(
					(response) => {
						if (disposed) return;
						const usage = extractAcpUsage(response) ?? pendingUsage;
						const context = pendingContext;
						const promptCost = pendingPromptCost;
						pendingUsage = undefined;
						pendingContext = undefined;
						pendingPromptCost = undefined;
						const reportedCost = computePromptCostDelta(lastCumulativeCost, promptCost);
						if (promptCost) {
							lastCumulativeCost = { ...promptCost };
						}
						if (context) {
							run.contextUsage({
								used: context.used,
								...(context.size !== undefined ? { size: context.size } : {}),
							});
						}
						if (usage) run.usage(usage);
						if (reportedCost) run.cost(reportedCost);
						const mapped = mapAcpStopReason(response.stopReason);
						run.endTurn(mapped.reason, mapped.errorMessage);
					},
					(error) => {
						pendingUsage = undefined;
						pendingContext = undefined;
						if (pendingPromptCost) {
							lastCumulativeCost = { ...pendingPromptCost };
							pendingPromptCost = undefined;
						}
						if (!disposed) run.fail(antigravityErrorMessage(error));
					},
				);
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			if (sessionId) void acp.connection.agent.notify("session/cancel", { sessionId }).catch(() => {});
			acp.close();
		},
	};
}
