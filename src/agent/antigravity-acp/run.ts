import { createHash, randomUUID } from "node:crypto";
import {
	createAssistantMessageEventStream,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Message,
	type Model,
	type ToolCall,
	type ToolResultMessage,
	type Usage,
	type UserMessage,
} from "@earendil-works/pi-ai";
import type { LhMessage } from "../../core/native-messages.ts";
import { PARKED_TOOL_TIMEOUT_MS } from "./constants.ts";
import {
	normalizeBridgeToolName,
	sanitizeBridgeToolArgs,
	type BridgeTool,
	type BridgeToolCall,
	type BridgeToolResult,
	type ToolBridge,
} from "./mcp-bridge.ts";
import {
	LeakedToolCallFilter,
	mergeTextBlocks,
	renderUserMessages,
	stripLeakedToolCallLines,
	userMessageBlocks,
	type PromptBlock,
} from "./transcript.ts";

export { stripLeakedToolCallLines };

export interface RunSession {
	start(prompt: PromptBlock[]): void;
	dispose(): void;
}

export type StepWriterMessage = AssistantMessage &
	Pick<LhMessage, "cliContextWindow" | "acpContextUsed" | "acpUsageReported" | "acpCost">;

export class StepWriter {
	readonly out: AssistantMessageEventStream = createAssistantMessageEventStream();
	readonly partial: StepWriterMessage;
	private openBlock?: { kind: "text" | "thinking"; index: number };
	private readonly textFilter = new LeakedToolCallFilter();
	private _ended = false;
	private endCallbacks: Array<() => void> = [];

	constructor(model: Model<Api>) {
		this.partial = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		this.out.push({ type: "start", partial: this.partial });
	}

	get ended(): boolean {
		return this._ended;
	}

	onEnd(cb: () => void): () => void {
		if (this._ended) {
			cb();
			return () => {};
		}
		this.endCallbacks.push(cb);
		return () => {
			this.endCallbacks = this.endCallbacks.filter((c) => c !== cb);
		};
	}

	private closeOpenBlock(): void {
		if (!this.openBlock) return;
		const { kind, index } = this.openBlock;
		const block = this.partial.content[index];
		if (kind === "text" && block?.type === "text") {
			this.out.push({ type: "text_end", contentIndex: index, content: block.text, partial: this.partial });
		} else if (kind === "thinking" && block?.type === "thinking") {
			this.out.push({ type: "thinking_end", contentIndex: index, content: block.thinking, partial: this.partial });
		}
		this.openBlock = undefined;
	}

	private closeBlock(): void {
		if (!this._ended) {
			this.emitTextChunk(this.textFilter.flush());
		}
		this.closeOpenBlock();
	}

	private emitTextChunk(chunk: string): string {
		if (!chunk) return "";
		if (this.openBlock?.kind !== "text") {
			this.closeOpenBlock();
			this.partial.content.push({ type: "text", text: "" });
			this.openBlock = { kind: "text", index: this.partial.content.length - 1 };
			this.out.push({ type: "text_start", contentIndex: this.openBlock.index, partial: this.partial });
		}
		(this.partial.content[this.openBlock.index] as { text: string }).text += chunk;
		this.out.push({ type: "text_delta", contentIndex: this.openBlock.index, delta: chunk, partial: this.partial });
		return chunk;
	}

	flushPendingText(): string {
		if (this._ended) return "";
		return this.emitTextChunk(this.textFilter.flush());
	}

	text(delta: string): string {
		if (this._ended || !delta) return "";
		return this.emitTextChunk(this.textFilter.push(delta));
	}

	thinking(delta: string): void {
		if (this._ended || !delta) return;
		if (this.openBlock?.kind !== "thinking") {
			this.closeBlock();
			this.partial.content.push({ type: "thinking", thinking: "" });
			this.openBlock = { kind: "thinking", index: this.partial.content.length - 1 };
			this.out.push({ type: "thinking_start", contentIndex: this.openBlock.index, partial: this.partial });
		}
		(this.partial.content[this.openBlock.index] as { thinking: string }).thinking += delta;
		this.out.push({ type: "thinking_delta", contentIndex: this.openBlock.index, delta, partial: this.partial });
	}

	toolCall(call: { id: string; name: string; arguments: Record<string, unknown> }): void {
		if (this._ended) return;
		this.closeBlock();
		const block: ToolCall = { type: "toolCall", id: call.id, name: call.name, arguments: call.arguments as ToolCall["arguments"] };
		this.partial.content.push(block);
		const index = this.partial.content.length - 1;
		this.out.push({ type: "toolcall_start", contentIndex: index, partial: this.partial });
		this.out.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: this.partial });
	}

	get leakedToolNames(): readonly string[] {
		return this.textFilter.leakedToolNames;
	}

	get toolCallIds(): string[] {
		return this.partial.content.flatMap((part) => (part.type === "toolCall" ? [part.id] : []));
	}

	usage(usage: Partial<Omit<Usage, "cost" | "totalTokens">>): void {
		if (this._ended) return;
		const u = this.partial.usage;
		if (this.partial.acpUsageReported) {
			if (usage.input !== undefined) u.input += usage.input;
			if (usage.output !== undefined) u.output += usage.output;
			if (usage.cacheRead !== undefined) u.cacheRead += usage.cacheRead;
			if (usage.cacheWrite !== undefined) u.cacheWrite += usage.cacheWrite;
			if (usage.cacheWrite1h !== undefined) u.cacheWrite1h = (u.cacheWrite1h ?? 0) + usage.cacheWrite1h;
			if (usage.reasoning !== undefined) u.reasoning = (u.reasoning ?? 0) + usage.reasoning;
			if (usage.imageOutput !== undefined) u.imageOutput = (u.imageOutput ?? 0) + usage.imageOutput;
		} else {
			Object.assign(u, usage);
			this.partial.acpUsageReported = true;
		}
		u.totalTokens = u.input + u.output + u.cacheRead + u.cacheWrite;
	}

	contextUsage(ctx: { used?: number; size?: number }): void {
		if (this._ended) return;
		if (ctx.used !== undefined && Number.isFinite(ctx.used) && ctx.used >= 0) {
			this.partial.acpContextUsed = ctx.used;
		}
		if (ctx.size !== undefined && Number.isSafeInteger(ctx.size) && ctx.size > 0) {
			this.partial.cliContextWindow = ctx.size;
		}
	}

	cost(cost: { amount: number; currency: string }): void {
		if (this._ended) return;
		if (!Number.isFinite(cost.amount) || cost.amount < 0 || !cost.currency.trim()) return;
		const prev = this.partial.acpCost;
		if (prev) {
			if (prev.currency === cost.currency) {
				this.partial.acpCost = {
					amount: Number((prev.amount + cost.amount).toPrecision(12)),
					currency: cost.currency,
				};
			} else {
				delete this.partial.acpCost;
			}
		} else {
			this.partial.acpCost = { amount: cost.amount, currency: cost.currency };
		}
	}

	done(reason: "stop" | "length" | "toolUse"): void {
		if (this._ended) return;
		this.closeBlock();
		this._ended = true;
		this.partial.stopReason = reason;
		for (const cb of this.endCallbacks) cb();
		this.endCallbacks = [];
		this.out.push({ type: "done", reason, message: this.partial });
		this.out.end();
	}

	fail(reason: "error" | "aborted", message: string): void {
		if (this._ended) return;
		this.closeBlock();
		this._ended = true;
		this.partial.stopReason = reason;
		this.partial.errorMessage = message;
		for (const cb of this.endCallbacks) cb();
		this.endCallbacks = [];
		this.out.push({ type: "error", reason, error: this.partial });
		this.out.end();
	}
}

export function toBridgeResult(result: ToolResultMessage, images = true): BridgeToolResult {
	const content: BridgeToolResult["content"] = result.content.map((part) =>
		part.type === "image"
			? images
				? { type: "image", data: part.data, mimeType: part.mimeType }
				: { type: "text", text: "[image omitted]" }
			: { type: "text", text: part.text },
	);
	return { content: content.length ? content : [{ type: "text", text: "" }], ...(result.isError ? { isError: true } : {}) };
}

function sha256(input: string): string {
	return createHash("sha256").update(input).digest("base64");
}

function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, v]) => v !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function messageKey(message: Message): string {
	let payload: unknown;
	if (message.role === "user") {
		const parts = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
		payload = [
			"user",
			parts.map((part) => (part.type === "text" ? ["text", part.text] : ["image", part.mimeType, sha256(part.data)])),
		];
	} else if (message.role === "assistant") {
		const normalizedText = message.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("")
			.trim();
		const toolCalls = message.content
			.filter((part) => part.type === "toolCall")
			.map((part) => ["toolCall", part.id, part.name, canonicalJson(part.arguments)]);
		payload = ["assistant", message.stopReason, normalizedText, toolCalls];
	} else if (message.role === "toolResult") {
		payload = [
			"toolResult",
			message.toolCallId,
			message.toolName,
			Boolean(message.isError),
			message.content.map((part) => (part.type === "text" ? ["text", part.text] : ["image", part.mimeType, sha256(part.data)])),
		];
	} else {
		payload = [message.role];
	}
	return sha256(JSON.stringify(payload));
}

export function conversationKeys(messages: readonly Message[]): string[] {
	return messages.filter((m) => m.role !== "system").map(messageKey);
}

const GRADED_QUESTION_TOOL_PRIORITY = ["quiz", "probe", "explain", "recall", "problem"] as const;
const LEAKED_QUESTION_TOOL_PRIORITY = [...GRADED_QUESTION_TOOL_PRIORITY, "ask_user_question"] as const;

const DROPPED_TOOL_EXCLUSION_RE =
	/\b(?:does this sequence work for you|how do you want to handle|would you like anything added|baseline assessment is recorded|assessment(?: is)? recorded|teaching phase takes over|handing (?:off|over) to (?:the )?teacher|teacher (?:takes|will take) over|take a look at the plan map|we['’]ve (?:finished|completed|covered) (?:the whole |all )?plan|session (?:is )?complete|wrap up here|want to switch to practice|while (?:that|the) (?:diagram|simulator|simulation|figure|visual|demo|animation) (?:builds|generates|loads|renders|runs|is building)|once (?:that|the) (?:diagram|simulator|simulation|figure|visual|demo|animation) (?:arrives|loads|finishes|renders|is ready)|wait(?:ing)? for (?:the |that )?(?:visual|demo|diagram|simulator|simulation|figure|animation))\b/i;

const DROPPED_TOOL_THINKING_RE =
	/\bdistractor|\banswer\s+options?\b|\bcorrectAnswer\b|\bmcp_learnharness_(?:quiz|probe|explain|recall|problem)\b|[`'"]?\b(?:quiz|probe|explain|recall|problem)\b[`'"]?\s+tool\b|\b(?:formulating|structuring|drafting|revising|posing|deploying|constructing|building|designing|preparing|crafting|closing\s+.{0,60}\s+with)\s+(?:the\s+|a\s+|an\s+)?(?:[\w-]+\s+){0,3}(?:assessment|verification|quiz|probe|question|check|test|prediction|predictive\s+prompt|multiple[- ]choice|choices|problem)\b|\bevaluation\s+trigger\b/i;

const DROPPED_TOOL_TEXT_RE =
	/\bhere is the .{0,60}(?:question|check|prediction|problem)\b|\b(?:sending|attaching|calling|re-sending|re-posting)\s+(?:the\s+)?(?:quiz|probe|problem|tool|question)\b|[`'"]?\b(?:quiz|probe|explain|recall|problem)\b[`'"]?\s+tool(?:\s+call)?\b|\bquiz tool is attached\b|\bprobing entry\b|\bmake your call on (?:this|the) (?:prediction|question|check)\b|\btry this (?:prediction|check|question)\b|\b(?:one\s+|a\s+)?quick\s+(?:check|concept\s+check|test|question)\s+(?:to\s+lock\s+in|before|on|for|now)\b|\bbefore\s+we\s+(?:move\s+on|go\s+further|continue|proceed)\b.{0,60}\b(?:check|test|question|lock\s+(?:this|that|it)?\s*in|quiz|probe|verify|try)\b|(?:^|[.!?\n]\s*)your\s+turn\b|\bcan\s+you\s+(?:predict|tell|identify|rank|compare|explain|spot|pick|determine|figure\s+out|work\s+out)\b|\blet['’]s\s+(?:check|verify|test)\s+(?:(?:this|that|your|the)\s+(?:.{0,80}\b(?:foundation|model|pathway|series|comparison|check|intuition|rule|understanding|idea|concept|mechanism|reaction|trend|case|prediction)\b|with\s+(?:a|one)\b)|(?:if|whether)\s+you\b)|\blet['’]s see how you handle\b/i;

function hasTrailingProseQuestion(text: string): boolean {
	const paragraphs = text
		.trim()
		.split(/\n\s*\n/)
		.map((p) => p.trim())
		.filter(Boolean);
	const last = paragraphs.at(-1);
	if (!last) return false;
	const stripped = last.replace(/[*_`"'”’)\]]+\s*$/, "");
	if (!/\?\s*$/.test(stripped)) return false;
	const sentence = stripped.split(/(?<=[.!?\n])\s+/).at(-1)?.trim() ?? stripped;
	const words = sentence
		.replace(/[^a-z0-9\s'-]/gi, " ")
		.trim()
		.split(/\s+/)
		.filter(Boolean);
	return words.length >= 3 || sentence.length >= 15;
}

export function detectDroppedQuestionTool(
	text: string,
	thinking: string,
	tools: readonly { name: string }[],
	leakedToolNames: readonly string[] = [],
): string | null {
	const available = new Set(tools.map((t) => t.name));
	const leaked = new Set(leakedToolNames);
	for (const name of LEAKED_QUESTION_TOOL_PRIORITY) {
		if (available.has(name) && leaked.has(name)) {
			return name;
		}
	}
	const candidates = GRADED_QUESTION_TOOL_PRIORITY.filter((name) => available.has(name));
	if (candidates.length === 0) return null;
	if (DROPPED_TOOL_EXCLUSION_RE.test(text)) return null;
	const combined = `${thinking}\n${text}`;
	const isProberMode = available.has("probe") && available.has("probe_done") && !available.has("quiz");
	if (isProberMode && text.trim().length > 0) {
		if (
			available.has("recall") &&
			/\bmcp_learnharness_recall\b|[`'"]?\brecall\b[`'"]?\s+tool\b|\brecall\s+(?:prompt|question|check)\b/i.test(combined)
		) {
			return "recall";
		}
		return "probe";
	}
	if (!DROPPED_TOOL_THINKING_RE.test(thinking) && !DROPPED_TOOL_TEXT_RE.test(text) && !hasTrailingProseQuestion(text)) {
		return null;
	}
	for (const name of candidates) {
		if (new RegExp(`\\bmcp_learnharness_${name}\\b|[\`'"]?\\b${name}\\b[\`'"]?\\s+tool\\b`, "i").test(combined)) {
			return name;
		}
	}
	return candidates[0]!;
}

interface CallRecord {
	id: string;
	name: string;
	arguments: Record<string, unknown>;
	receivedAt: number;
	answer?: (result: BridgeToolResult) => void;
}

export interface ResumePlan {
	deliveries: Array<{ call: CallRecord; result: BridgeToolResult }>;
}

const SURFACE_DEBOUNCE_MS = 150;

export interface AntigravityRunOptions {
	key: string;
	signature: string;
	tools: BridgeTool[];
	idleMs: number;
	background?: boolean;
	onClosed: (run: AntigravityRun) => void;
}

export type ParkOfferHandler = (message: AssistantMessage, generation: number) => void;

export class AntigravityRun {
	readonly key: string;
	readonly signature: string;
	readonly tools: BridgeTool[];
	readonly ownedByBackground: boolean;
	private activeTurnBackground = false;
	private state: "running" | "parked" | "idle" | "closed" = "running";
	private generation = 0;
	private writer?: StepWriter;
	private calls: CallRecord[] = [];
	private unsurfaced: CallRecord[] = [];
	private buffered: Array<{ kind: "text" | "thinking"; delta: string }> = [];
	private bufferedUsage?: Partial<Omit<Usage, "cost" | "totalTokens">>;
	private bufferedCost?: { amount: number; currency: string };
	private pendingContext?: { used?: number; size?: number };
	private turnText = "";
	private turnThinking = "";
	private droppedToolRetries = 0;
	private leakedToolOffset = 0;
	private probeConcluded = false;
	private surfaceTimer?: ReturnType<typeof setTimeout>;
	private idleTimer?: ReturnType<typeof setTimeout>;
	private terminalStopReason: "stop" | "length" | "aborted" | "error" | null = null;
	private stepKeys: string[] = [];
	private seenKeys: string[] = [];
	private cancelSignal?: AbortSignal;
	private cancelHandler?: () => void;
	private readonly initController = new AbortController();
	private parkOffer?: ParkOfferHandler;
	session?: RunSession;
	bridge?: ToolBridge;
	lastUsed = Date.now();

	private readonly options: AntigravityRunOptions;

	constructor(options: AntigravityRunOptions) {
		this.options = options;
		this.key = options.key;
		this.signature = options.signature;
		this.tools = options.tools;
		this.ownedByBackground = Boolean(options.background);
		this.activeTurnBackground = this.ownedByBackground;
	}

	get background(): boolean {
		return this.ownedByBackground || this.activeTurnBackground;
	}

	get closed(): boolean {
		return this.state === "closed";
	}

	get parked(): boolean {
		return this.state === "parked";
	}

	get idle(): boolean {
		return this.state === "idle";
	}

	get currentGeneration(): number {
		return this.generation;
	}

	get initSignal(): AbortSignal {
		return this.initController.signal;
	}

	generationMatches(generation: number): boolean {
		return this.generation === generation;
	}

	setCancellation(signal: AbortSignal | undefined, onAbort: () => void): void {
		if (this.cancelSignal && this.cancelHandler) {
			this.cancelSignal.removeEventListener("abort", this.cancelHandler);
		}
		this.cancelSignal = signal;
		this.cancelHandler = signal ? onAbort : undefined;
		if (signal && this.cancelHandler) {
			signal.addEventListener("abort", this.cancelHandler, { once: true });
			if (signal.aborted) this.cancelHandler();
		}
	}

	clearCancellation(): void {
		if (this.cancelSignal && this.cancelHandler) {
			this.cancelSignal.removeEventListener("abort", this.cancelHandler);
		}
		this.cancelSignal = undefined;
		this.cancelHandler = undefined;
	}

	attach(writer: StepWriter, messages: readonly Message[], background = false, onParkOffer?: ParkOfferHandler): void {
		this.writer = writer;
		this.state = "running";
		this.activeTurnBackground = background;
		this.stepKeys = conversationKeys(messages);
		this.turnText = "";
		this.turnThinking = "";
		this.droppedToolRetries = 0;
		this.leakedToolOffset = 0;
		this.probeConcluded = messages.some((m) => m.role === "toolResult" && m.toolName === "probe_done" && !m.isError);
		this.parkOffer = onParkOffer;
		if (this.pendingContext) {
			writer.contextUsage(this.pendingContext);
		}
	}

	text(delta: string): void {
		if (this.writer && !this.writer.ended) {
			this.turnText += this.writer.text(delta);
		} else if (delta) {
			this.buffered.push({ kind: "text", delta });
		}
	}

	thinking(delta: string): void {
		if (this.writer && !this.writer.ended) {
			this.writer.thinking(delta);
			this.turnThinking += delta;
		} else if (delta) {
			this.buffered.push({ kind: "thinking", delta });
		}
	}

	usage(usage: Partial<Omit<Usage, "cost" | "totalTokens">>): void {
		if (this.closed) return;
		if (this.writer && !this.writer.ended) {
			this.writer.usage(usage);
		} else {
			this.bufferedUsage = { ...this.bufferedUsage, ...usage };
		}
	}

	contextUsage(ctx: { used?: number; size?: number }): void {
		if (this.closed || this.state === "idle") return;
		const next: { used?: number; size?: number } = { ...this.pendingContext };
		if (ctx.used !== undefined && Number.isFinite(ctx.used) && ctx.used >= 0) {
			next.used = ctx.used;
		}
		if (ctx.size !== undefined && Number.isSafeInteger(ctx.size) && ctx.size > 0) {
			next.size = ctx.size;
		}
		if (next.used === undefined && next.size === undefined) return;
		this.pendingContext = next;
		if (this.writer && !this.writer.ended) {
			this.writer.contextUsage(next);
		}
	}

	cost(cost: { amount: number; currency: string }): void {
		if (this.closed) return;
		if (!Number.isFinite(cost.amount) || cost.amount < 0 || !cost.currency.trim()) return;
		if (this.writer && !this.writer.ended) {
			this.writer.cost(cost);
		} else if (this.bufferedCost) {
			if (this.bufferedCost.currency === cost.currency) {
				this.bufferedCost = {
					amount: Number((this.bufferedCost.amount + cost.amount).toPrecision(12)),
					currency: cost.currency,
				};
			} else {
				this.bufferedCost = undefined;
			}
		} else {
			this.bufferedCost = { amount: cost.amount, currency: cost.currency };
		}
	}

	endTurn(reason: "stop" | "length" | "aborted" | "error", errorMessage?: string): void {
		// A tool-use step has already ended for the harness, not for ACP.
		// Its outstanding MCP responses still own the live continuation.
		if (this.closed) return;
		if (reason === "aborted" || reason === "error") {
			this.terminalStopReason = reason;
			if (this.writer && !this.writer.ended) {
				this.flushBuffered();
			}
			const fallback = reason === "aborted" ? "Antigravity request was cancelled." : "Antigravity request failed.";
			this.fail(errorMessage ?? fallback, reason);
			return;
		}
		this.terminalStopReason = reason;
		if (this.state === "parked") return;
		if (this.writer && !this.writer.ended) {
			if (this.calls.length > 0 || this.writer.toolCallIds.length > 0) {
				clearTimeout(this.surfaceTimer);
				this.surfaceTimer = undefined;
				this.surfaceCalls();
				this.park();
				return;
			}
			this.flushBuffered();
			this.turnText += this.writer.flushPendingText();
			if (
				reason === "stop" &&
				this.session &&
				this.calls.length === 0 &&
				this.writer.toolCallIds.length === 0 &&
				this.droppedToolRetries < 2
			) {
				const attemptLeaked = this.writer.leakedToolNames.slice(this.leakedToolOffset);
				if (this.turnText.trim() === "") {
					this.droppedToolRetries += 1;
					this.leakedToolOffset = this.writer.leakedToolNames.length;
					this.terminalStopReason = null;
					this.turnText = "";
					this.turnThinking = "";
					this.session.start([
						{
							type: "text",
							text: "Your previous response produced no visible reply or tool call for the learner. Reply to the learner now and emit any required native mcp_learnharness_* tool call directly (never write bracketed [tool call: ...] text).",
						},
					]);
					return;
				}
				const droppedTool = !this.probeConcluded
					? detectDroppedQuestionTool(this.turnText, this.turnThinking, this.tools, attemptLeaked)
					: null;
				if (droppedTool) {
					const leakedMatch = attemptLeaked.includes(droppedTool);
					this.droppedToolRetries += 1;
					this.leakedToolOffset = this.writer.leakedToolNames.length;
					this.terminalStopReason = null;
					this.turnText = "";
					this.turnThinking = "";
					this.session.start([
						{
							type: "text",
							text: leakedMatch
								? `Your previous response printed a pseudo-tool-call tag instead of invoking a real tool, so it was stripped and no card appeared in the UI. Never print [tool call: ...] or <tool_call> text. Emit ONLY the native mcp_learnharness_${droppedTool} tool call now.`
								: `Your previous response prepared or announced a question for the learner, but ended without emitting any tool call — so no question card appeared in the UI. Do NOT repeat your explanation or add filler prose. Emit ONLY the native mcp_learnharness_${droppedTool} tool call now.`,
						},
					]);
					return;
				}
			}
			this.finish(reason);
		} else {
			this.close();
		}
	}

	fail(message: string, reason: "error" | "aborted" = "error"): void {
		this.writer?.fail(reason, message);
		this.close();
	}

	onBridgeCall(request: BridgeToolCall): Promise<BridgeToolResult> {
		if (this.closed) {
			return Promise.resolve({ content: [{ type: "text", text: "The session ended before the tool could run." }], isError: true });
		}
		const name = normalizeBridgeToolName(request.name, this.tools);
		const tool = this.tools.find((t) => t.name === name);
		if (!tool) {
			return Promise.resolve({ content: [{ type: "text", text: `Unknown tool: ${request.name}` }], isError: true });
		}
		const args = sanitizeBridgeToolArgs(request.arguments, tool);
		const record: CallRecord = { id: `agy-${randomUUID()}`, name, arguments: args, receivedAt: Date.now() };
		this.calls.push(record);
		return this.awaitResult(record, request);
	}

	private awaitResult(record: CallRecord, request: BridgeToolCall): Promise<BridgeToolResult> {
		return new Promise<BridgeToolResult>((resolve) => {
			let settled = false;
			const onAbort = () => {
				this.calls = this.calls.filter((c) => c !== record);
				this.unsurfaced = this.unsurfaced.filter((c) => c !== record);
				settle({ content: [{ type: "text", text: "Tool call cancelled." }], isError: true });
				if (this.state === "parked") this.close();
			};
			const settle = (result: BridgeToolResult) => {
				if (settled) return;
				settled = true;
				request.abandoned.removeEventListener("abort", onAbort);
				record.answer = undefined;
				resolve(result);
			};
			record.answer = settle;
			request.abandoned.addEventListener("abort", onAbort, { once: true });
			if (request.abandoned.aborted) {
				onAbort();
				return;
			}
			this.unsurfaced.push(record);
			if (this.state === "parked") {
				this.armParkedTimer();
			} else {
				this.scheduleSurface();
			}
		});
	}

	private armParkedTimer(): void {
		clearTimeout(this.idleTimer);
		const oldestReceivedAt = this.calls.length > 0 ? Math.min(...this.calls.map((c) => c.receivedAt)) : Date.now();
		const remainingParkedMs = Math.max(1, PARKED_TOOL_TIMEOUT_MS - (Date.now() - oldestReceivedAt));
		const timeoutMs = Math.min(this.options.idleMs, remainingParkedMs);
		this.idleTimer = setTimeout(() => this.close(), timeoutMs);
		this.idleTimer.unref?.();
	}

	private surfaceCalls(): void {
		if (!this.writer || this.writer.ended) return;
		for (const call of this.unsurfaced) this.writer.toolCall(call);
		this.unsurfaced = [];
	}

	private scheduleSurface(): void {
		if (this.surfaceTimer || this.state !== "running" || !this.unsurfaced.length) return;
		this.surfaceTimer = setTimeout(() => {
			this.surfaceTimer = undefined;
			if (this.state !== "running" || !this.writer || this.writer.ended || !this.unsurfaced.length) return;
			this.surfaceCalls();
			this.park();
		}, SURFACE_DEBOUNCE_MS);
		this.surfaceTimer.unref?.();
	}

	planResume(messages: readonly Message[], signature: string, images = true): ResumePlan | null {
		if (this.state !== "parked" || this.signature !== signature || !this.session) return null;
		const nonSystem = messages.filter((m) => m.role !== "system");
		const keys = nonSystem.map(messageKey);
		if (keys.length <= this.seenKeys.length) return null;
		for (let i = 0; i < this.seenKeys.length; i++) {
			if (keys[i] !== this.seenKeys[i]) return null;
		}
		const suffix = nonSystem.slice(this.seenKeys.length);
		const leadingResults: ToolResultMessage[] = [];
		const trailingUsers: UserMessage[] = [];
		let seenUser = false;
		for (const msg of suffix) {
			if (msg.role === "toolResult") {
				if (seenUser) return null;
				leadingResults.push(msg);
			} else if (msg.role === "user") {
				seenUser = true;
				trailingUsers.push(msg);
			} else {
				return null;
			}
		}

		const surfaced = this.calls.filter((c) => !this.unsurfaced.includes(c));
		if (surfaced.length === 0 || leadingResults.length !== surfaced.length) return null;
		const byId = new Map<string, ToolResultMessage>();
		for (const result of leadingResults) {
			if (byId.has(result.toolCallId)) return null;
			byId.set(result.toolCallId, result);
		}
		for (const call of surfaced) {
			const matched = byId.get(call.id);
			if (!matched || matched.toolName !== call.name || typeof call.answer !== "function") return null;
		}

		if (trailingUsers.length === 0) {
			return {
				deliveries: surfaced.map((call) => ({
					call,
					result: toBridgeResult(byId.get(call.id)!, images),
				})),
			};
		}

		if (surfaced.length !== 1) return null;
		const call = surfaced[0]!;
		const toolResult = byId.get(call.id)!;
		if (toolResult.isError) return null;
		if (this.unsurfaced.length > 0 || this.buffered.length > 0 || this.terminalStopReason !== null) {
			return null;
		}

		const content: BridgeToolResult["content"] = toolResult.content.map((part) =>
			part.type === "image"
				? images
					? { type: "image", data: part.data, mimeType: part.mimeType }
					: { type: "text", text: "[image omitted]" }
				: { type: "text", text: part.text },
		);
		for (const userMsg of trailingUsers) {
			const blocks = userMessageBlocks(userMsg, {
				label: "[user]",
				images,
				omittedImageText: "[image omitted]",
			});
			if (blocks.length === 0) {
				content.push({ type: "text", text: "[user]" });
			} else {
				content.push(...blocks);
			}
		}
		const mergedContent = mergeTextBlocks(content);
		if (mergedContent.length === 0) return null;
		return {
			deliveries: [{ call, result: { content: mergedContent } }],
		};
	}

	resume(
		writer: StepWriter,
		messages: readonly Message[],
		plan: ResumePlan,
		background = false,
		onParkOffer?: ParkOfferHandler,
	): void {
		clearTimeout(this.idleTimer);
		this.idleTimer = undefined;
		const deliveryCalls = new Set(plan.deliveries.map((d) => d.call));
		if (
			this.state !== "parked" ||
			!this.session ||
			plan.deliveries.some((d) => !this.calls.includes(d.call) || typeof d.call.answer !== "function")
		) {
			writer.fail("error", "The Antigravity parked call is no longer active.");
			this.close();
			return;
		}
		this.attach(writer, messages, background, onParkOffer);
		this.calls = this.calls.filter((c) => !deliveryCalls.has(c));
		this.flushBuffered();
		for (const { call, result } of plan.deliveries) {
			if (this.closed) return;
			const answer = call.answer;
			if (!answer) {
				this.fail("The Antigravity parked call closed before delivery.");
				return;
			}
			answer(result);
		}
		if (this.closed) return;
		if (this.terminalStopReason !== null && this.unsurfaced.length === 0) {
			this.flushBuffered();
			this.finish(this.terminalStopReason);
			return;
		}
		this.scheduleSurface();
	}

	canContinueIdle(messages: readonly Message[], signature: string): boolean {
		if (this.state !== "idle" || this.signature !== signature || !this.session) return false;
		const nonSystem = messages.filter((m) => m.role !== "system");
		const keys = nonSystem.map(messageKey);
		if (keys.length <= this.seenKeys.length) return false;
		for (let i = 0; i < this.seenKeys.length; i++) {
			if (keys[i] !== this.seenKeys[i]) return false;
		}
		for (let i = this.seenKeys.length; i < nonSystem.length; i++) {
			if (nonSystem[i]?.role !== "user") return false;
		}
		return true;
	}

	continueIdle(
		writer: StepWriter,
		messages: readonly Message[],
		images: boolean,
		background = false,
		onParkOffer?: ParkOfferHandler,
	): void {
		clearTimeout(this.idleTimer);
		this.idleTimer = undefined;
		if (this.state !== "idle" || !this.session) {
			writer.fail("error", "The Antigravity idle session is no longer active.");
			this.close();
			return;
		}
		const nonSystem = messages.filter((m) => m.role !== "system");
		const appended = nonSystem.slice(this.seenKeys.length) as UserMessage[];
		this.bufferedUsage = undefined;
		this.bufferedCost = undefined;
		this.pendingContext = undefined;
		this.attach(writer, messages, background, onParkOffer);
		try {
			this.session.start(renderUserMessages(appended, { images }));
		} catch (error) {
			this.fail(error instanceof Error ? error.message : String(error));
		}
	}

	private flushBuffered(): void {
		if (!this.writer || this.writer.ended) return;
		for (const item of this.buffered) {
			if (item.kind === "text") {
				this.turnText += this.writer.text(item.delta);
			} else {
				this.writer.thinking(item.delta);
				this.turnThinking += item.delta;
			}
		}
		this.buffered = [];
		if (this.pendingContext) {
			this.writer.contextUsage(this.pendingContext);
		}
		if (this.bufferedUsage) {
			this.writer.usage(this.bufferedUsage);
			this.bufferedUsage = undefined;
		}
		if (this.bufferedCost) {
			this.writer.cost(this.bufferedCost);
			this.bufferedCost = undefined;
		}
	}

	private park(): void {
		const writer = this.writer;
		this.writer = undefined;
		this.state = "parked";
		this.generation += 1;
		const parkGen = this.generation;
		this.lastUsed = Date.now();
		this.armParkedTimer();
		if (writer && !writer.ended) {
			writer.partial.stopReason = "toolUse";
			this.seenKeys = [...this.stepKeys, messageKey(writer.partial)];
			this.parkOffer?.(writer.partial, parkGen);
			writer.done("toolUse");
		}
	}

	private finish(reason: "stop" | "length" | "aborted" | "error", errorMessage?: string): void {
		if (reason === "aborted" || reason === "error") {
			const fallback = reason === "aborted" ? "Antigravity request was cancelled." : "Antigravity request failed.";
			this.fail(errorMessage ?? fallback, reason);
			return;
		}
		const writer = this.writer;
		this.writer = undefined;
		if (reason === "stop" && !this.ownedByBackground && this.session) {
			this.activeTurnBackground = false;
			this.clearCancellation();
			this.terminalStopReason = null;
			this.bufferedUsage = undefined;
			this.bufferedCost = undefined;
			this.pendingContext = undefined;
			this.turnText = "";
			this.turnThinking = "";
			this.droppedToolRetries = 0;
			this.leakedToolOffset = 0;
			this.parkOffer = undefined;
			this.state = "idle";
			this.lastUsed = Date.now();
			clearTimeout(this.idleTimer);
			this.idleTimer = setTimeout(() => this.close(), this.options.idleMs);
			this.idleTimer.unref?.();
			if (writer && !writer.ended) {
				writer.partial.stopReason = "stop";
				this.seenKeys = [...this.stepKeys, messageKey(writer.partial)];
				writer.done("stop");
			}
			return;
		}
		this.clearCancellation();
		writer?.done(reason);
		this.close();
	}

	close(): void {
		if (this.state === "closed") return;
		this.state = "closed";
		this.generation += 1;
		this.initController.abort("closed");
		this.bufferedUsage = undefined;
		this.bufferedCost = undefined;
		this.pendingContext = undefined;
		clearTimeout(this.idleTimer);
		this.idleTimer = undefined;
		clearTimeout(this.surfaceTimer);
		this.surfaceTimer = undefined;
		this.clearCancellation();
		this.parkOffer = undefined;
		this.writer?.fail("error", "The Antigravity session closed.");
		this.writer = undefined;
		const closedMessage = { content: [{ type: "text" as const, text: "The session closed before the tool result arrived." }], isError: true };
		for (const call of this.calls) call.answer?.(closedMessage);
		this.calls = [];
		this.unsurfaced = [];
		this.session?.dispose();
		this.session = undefined;
		void this.bridge?.close();
		this.bridge = undefined;
		this.options.onClosed(this);
	}
}

const MAX_RUNS = 6;
const REGISTRY = Symbol.for("lh.antigravity.runs");

function registry(): Map<string, AntigravityRun> {
	const g = globalThis as typeof globalThis & { [REGISTRY]?: Map<string, AntigravityRun> };
	if (!g[REGISTRY]) {
		const runs = new Map<string, AntigravityRun>();
		g[REGISTRY] = runs;
		process.once("exit", () => {
			for (const run of [...runs.values()]) run.close();
		});
	}
	return g[REGISTRY];
}

export function findRun(key: string): AntigravityRun | undefined {
	return registry().get(key);
}

export function createRun(options: Omit<AntigravityRunOptions, "onClosed">): AntigravityRun {
	const runs = registry();
	runs.get(options.key)?.close();
	const evictable = [...runs.values()]
		.filter((run) => run.parked || run.idle)
		.sort((a, b) => a.lastUsed - b.lastUsed);
	while (runs.size >= MAX_RUNS && evictable.length) evictable.shift()!.close();
	if (runs.size >= MAX_RUNS) {
		throw new Error(`Antigravity reached maximum concurrent active runs (${MAX_RUNS}).`);
	}
	const run = new AntigravityRun({
		...options,
		onClosed: (closed) => {
			if (runs.get(closed.key) === closed) runs.delete(closed.key);
		},
	});
	runs.set(options.key, run);
	return run;
}

export function closeAntigravityRuns(options: { backgroundOnly?: boolean } = {}): void {
	for (const run of [...registry().values()]) {
		if (!options.backgroundOnly || run.background) run.close();
	}
}
