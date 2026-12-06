import type { AssistantMessage, ImageContent, Message, TextContent, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";

export type PromptBlock = TextContent | ImageContent;

const PREAMBLE = [
	"The conversation so far is reproduced below, oldest first. Earlier messages and tool exchanges are prefixed with bracketed headers ([user], [assistant], [tool call <name>], [tool result <name>]).",
	"Treat it as your own conversation history: continue as the assistant. Do not echo these bracketed transcript headers or emit XML tool tags; invoke tools natively.",
	"Never write [tool call: ...] text or stop after announcing a question without emitting the native tool call.",
].join(" ");

export function mergeTextBlocks(blocks: readonly PromptBlock[]): PromptBlock[] {
	const merged: PromptBlock[] = [];
	for (const block of blocks) {
		if (block.type === "text") {
			if (!block.text) continue;
			const prev = merged[merged.length - 1];
			if (prev?.type === "text") {
				prev.text = `${prev.text}\n\n${block.text}`;
			} else {
				merged.push({ type: "text", text: block.text });
			}
		} else {
			merged.push(block);
		}
	}
	return merged;
}

export function finalizeBlocks(blocks: readonly PromptBlock[], options: { images: boolean }): PromptBlock[] {
	const normalized = options.images
		? blocks
		: blocks.map((block) =>
				block.type === "image"
					? { type: "text" as const, text: `[image omitted: ${block.mimeType}]` }
					: block,
			);
	const merged = mergeTextBlocks(normalized);
	return merged.length > 0 ? merged : [{ type: "text", text: "Continue." }];
}

export function userMessageBlocks(
	message: UserMessage,
	options: { wrap?: boolean; label?: string; images: boolean; omittedImageText?: string },
): PromptBlock[] {
	const parts = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
	const out: PromptBlock[] = [];
	const label = options.label ?? (options.wrap ? "[user]" : undefined);
	let labeled = false;
	for (const part of parts) {
		if (part.type === "image") {
			if (label && !labeled) {
				out.push({ type: "text", text: label });
				labeled = true;
			}
			out.push(
				options.images
					? { type: "image", data: part.data, mimeType: part.mimeType }
					: { type: "text", text: options.omittedImageText ?? `[image omitted: ${part.mimeType}]` },
			);
		} else if (part.text) {
			if (label && !labeled) {
				out.push({ type: "text", text: `${label}\n${part.text}` });
				labeled = true;
			} else {
				out.push({ type: "text", text: part.text });
			}
		}
	}
	return out;
}

export function renderUserMessages(messages: readonly UserMessage[], options: { images: boolean }): PromptBlock[] {
	const blocks: PromptBlock[] = [];
	for (const message of messages) {
		blocks.push(...userMessageBlocks(message, { wrap: false, images: options.images }));
	}
	return finalizeBlocks(blocks, options);
}

const LEAKED_TOOL_CALL_LINE_RE = /^\s*(?:\[tool\s*call(?:\s*:|\s+)[^\]]*\]|<\/?tool_call\b[^>]*>)\s*$/i;

export function isLeakedToolCallLine(line: string): boolean {
	return LEAKED_TOOL_CALL_LINE_RE.test(line);
}

function normalizeLeakedToolName(raw: string): string {
	return raw
		.trim()
		.replace(/^['"`]|['"`]$/g, "")
		.replace(/^(?:mcp__learnharness__|mcp_learnharness_|learnharness[:/.])/i, "")
		.trim();
}

export function extractLeakedToolName(line: string): string | null {
	const trimmed = line.trim();
	const bracket = trimmed.match(/^\[tool\s*call(?:\s*:|\s+)([^\]]+)\]$/i);
	if (bracket) {
		const token = bracket[1]!.trim().split(/[\s({]+/)[0];
		if (!token) return null;
		const normalized = normalizeLeakedToolName(token);
		return normalized || null;
	}
	const xmlOpen = trimmed.match(/^<tool_call\b([^>]*)>$/i);
	if (xmlOpen) {
		const attrs = xmlOpen[1] ?? "";
		const attrMatch = attrs.match(/\b(?:name|tool)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
		const raw = attrMatch?.[1] ?? attrMatch?.[2] ?? attrMatch?.[3];
		if (raw) {
			const normalized = normalizeLeakedToolName(raw);
			return normalized || null;
		}
		const bare = attrs.trim().split(/\s+/)[0];
		if (bare && !bare.includes("=") && /^[a-z0-9_.:/-]+$/i.test(bare)) {
			const normalized = normalizeLeakedToolName(bare);
			return normalized || null;
		}
	}
	return null;
}

function couldMatchLeakedToolCallPrefix(line: string): boolean {
	const s = line.replace(/^[ \t\r]+/, "");
	if (s.length === 0) return true;
	const lower = s.toLowerCase();
	if (lower.startsWith("[")) {
		if (lower.length <= 5) return "[tool".startsWith(lower);
		if (!lower.startsWith("[tool")) return false;
		const rest = lower.slice(5);
		if (/^[ \t]*$/.test(rest)) return true;
		const afterWs = rest.replace(/^[ \t]+/, "");
		if (afterWs.length <= 4) return "call".startsWith(afterWs);
		if (!afterWs.startsWith("call")) return false;
		const afterCall = afterWs.slice(4);
		if (afterCall === "") return true;
		return /^(?:[ \t]*:|[ \t]+)[^\]]*(?:\][ \t\r]*)?$/.test(afterCall);
	}
	if (lower.startsWith("<")) {
		const target = lower.startsWith("</") ? "</tool_call" : "<tool_call";
		if (lower.length <= target.length) return target.startsWith(lower);
		if (!lower.startsWith(target)) return false;
		const afterTag = lower.slice(target.length);
		return /^(?![a-z0-9_])[^>]*>?[ \t\r]*$/.test(afterTag);
	}
	return false;
}

export class LeakedToolCallFilter {
	private atLineStart = true;
	private pendingLine = "";
	private pendingBlanks = "";
	private emittedAny = false;
	private justDroppedLeaked = false;
	private trailingNewlines = 0;
	private readonly _leakedToolNames: string[] = [];

	get leakedToolNames(): readonly string[] {
		return this._leakedToolNames;
	}

	private recordLeakedLine(line: string): void {
		const name = extractLeakedToolName(line);
		if (name) {
			this._leakedToolNames.push(name);
		}
	}

	private countNewlines(s: string): number {
		let count = 0;
		for (let i = 0; i < s.length; i++) {
			if (s[i] === "\n") count++;
		}
		return count;
	}

	private recordEmitted(out: string, chunk: string): string {
		if (!chunk) return out;
		this.emittedAny = true;
		let nl = 0;
		for (let i = chunk.length - 1; i >= 0; i--) {
			if (chunk[i] === "\n") nl++;
			else break;
		}
		this.trailingNewlines = nl === chunk.length ? this.trailingNewlines + nl : nl;
		return out + chunk;
	}

	push(delta: string): string {
		if (!delta) return "";
		let out = "";
		let i = 0;
		while (i < delta.length) {
			if (!this.atLineStart) {
				const nl = delta.indexOf("\n", i);
				if (nl === -1) {
					out = this.recordEmitted(out, delta.slice(i));
					break;
				}
				out = this.recordEmitted(out, delta.slice(i, nl + 1));
				this.atLineStart = true;
				this.justDroppedLeaked = false;
				i = nl + 1;
				continue;
			}

			const nl = delta.indexOf("\n", i);
			const end = nl === -1 ? delta.length : nl + 1;
			this.pendingLine += delta.slice(i, nl === -1 ? delta.length : nl);

			if (nl !== -1) {
				const line = this.pendingLine;
				this.pendingLine = "";
				if (isLeakedToolCallLine(line)) {
					this.recordLeakedLine(line);
					this.justDroppedLeaked = true;
					if (!this.emittedAny) {
						this.pendingBlanks = "";
					}
				} else if (/^[ \t\r]*$/.test(line)) {
					const blank = `${line}\n`;
					if (this.justDroppedLeaked) {
						if (this.emittedAny && this.trailingNewlines + this.countNewlines(this.pendingBlanks) < 2) {
							this.pendingBlanks += blank;
						}
					} else {
						this.pendingBlanks += blank;
					}
				} else {
					if (this.pendingBlanks) {
						out = this.recordEmitted(out, this.pendingBlanks);
						this.pendingBlanks = "";
					}
					out = this.recordEmitted(out, `${line}\n`);
					this.justDroppedLeaked = false;
				}
				this.atLineStart = true;
				i = end;
			} else {
				if (!couldMatchLeakedToolCallPrefix(this.pendingLine)) {
					if (this.pendingBlanks) {
						out = this.recordEmitted(out, this.pendingBlanks);
						this.pendingBlanks = "";
					}
					out = this.recordEmitted(out, this.pendingLine);
					this.pendingLine = "";
					this.atLineStart = false;
					this.justDroppedLeaked = false;
				}
				break;
			}
		}
		return out;
	}

	flush(): string {
		let out = "";
		if (this.pendingLine) {
			const line = this.pendingLine;
			this.pendingLine = "";
			if (isLeakedToolCallLine(line)) {
				this.recordLeakedLine(line);
				this.justDroppedLeaked = true;
				if (!this.emittedAny) {
					this.pendingBlanks = "";
				}
			} else if (/^[ \t\r]*$/.test(line)) {
				if (!this.justDroppedLeaked) {
					if (this.pendingBlanks) {
						out = this.recordEmitted(out, this.pendingBlanks);
						this.pendingBlanks = "";
					}
					out = this.recordEmitted(out, line);
				} else {
					this.pendingBlanks = "";
				}
			} else {
				if (this.pendingBlanks) {
					out = this.recordEmitted(out, this.pendingBlanks);
					this.pendingBlanks = "";
				}
				out = this.recordEmitted(out, line);
				this.justDroppedLeaked = false;
			}
		}
		if (this.pendingBlanks) {
			if (!this.justDroppedLeaked) {
				out = this.recordEmitted(out, this.pendingBlanks);
			}
			this.pendingBlanks = "";
		}
		this.atLineStart = true;
		this.justDroppedLeaked = false;
		return out;
	}
}

export function stripLeakedToolCallLines(text: string): string {
	if (!text) return text;
	const filter = new LeakedToolCallFilter();
	return filter.push(text) + filter.flush();
}

function assistantBlock(message: AssistantMessage): PromptBlock | undefined {
	const lines: string[] = [];
	for (const part of message.content) {
		if (part.type === "text") {
			const cleaned = stripLeakedToolCallLines(part.text).trimEnd();
			if (cleaned.trim()) {
				lines.push(`[assistant]\n${cleaned}`);
			}
		} else if (part.type === "toolCall") {
			lines.push(`[tool call ${part.name}] ${JSON.stringify(part.arguments)}`);
		}
	}
	return lines.length ? { type: "text", text: lines.join("\n\n") } : undefined;
}

function toolResultBlocks(
	message: ToolResultMessage,
	options: { images: boolean; omittedImageText?: string },
): PromptBlock[] {
	const text = message.content
		.filter((part): part is TextContent => part.type === "text")
		.map((part) => part.text)
		.join("\n");
	const label = message.isError ? `[tool result ${message.toolName} (error)]` : `[tool result ${message.toolName}]`;
	const out: PromptBlock[] = [{ type: "text", text: text ? `${label}\n${text}` : label }];
	for (const part of message.content) {
		if (part.type === "image") {
			out.push(
				options.images
					? { type: "image", data: part.data, mimeType: part.mimeType }
					: { type: "text", text: options.omittedImageText ?? `[image omitted: ${part.mimeType}]` },
			);
		}
	}
	return out;
}

export function renderTranscript(messages: readonly Message[], options: { images: boolean }): PromptBlock[] {
	const nonSystem = messages.filter((m) => m.role !== "system");
	const pendingCalls: Array<{ id: string; name: string }> = [];
	const conversation: Message[] = [];
	for (const message of nonSystem) {
		if (message.role === "assistant") {
			if (message.stopReason === "aborted" || message.stopReason === "error") {
				continue;
			}
			for (const part of message.content) {
				if (part.type === "toolCall") {
					pendingCalls.push({ id: part.id, name: part.name });
				}
			}
			conversation.push(message);
		} else if (message.role === "toolResult") {
			const matchIndex = pendingCalls.findIndex(
				(call) => call.id === message.toolCallId && call.name === message.toolName,
			);
			if (matchIndex < 0) {
				continue;
			}
			pendingCalls.splice(matchIndex, 1);
			conversation.push(message);
		} else {
			conversation.push(message);
		}
	}

	let tail = conversation.length;
	while (tail > 0 && conversation[tail - 1]!.role === "user") tail--;
	const history = conversation.slice(0, tail);
	const current = conversation.slice(tail) as UserMessage[];
	let lastAssistantIndex = -1;
	for (let i = history.length - 1; i >= 0; i--) {
		if (history[i]!.role === "assistant") {
			lastAssistantIndex = i;
			break;
		}
	}

	const blocks: PromptBlock[] = [];
	if (history.length > 0) {
		blocks.push({ type: "text", text: PREAMBLE });
		for (let i = 0; i < history.length; i++) {
			const message = history[i]!;
			const earlier = lastAssistantIndex >= 0 && i <= lastAssistantIndex;
			const includeImages = options.images && !earlier;
			const omittedImageText = earlier ? "[earlier image omitted]" : undefined;
			if (message.role === "user") {
				blocks.push(...userMessageBlocks(message, { wrap: true, images: includeImages, omittedImageText }));
			} else if (message.role === "assistant") {
				const block = assistantBlock(message);
				if (block) blocks.push(block);
			} else if (message.role === "toolResult") {
				blocks.push(...toolResultBlocks(message, { images: includeImages, omittedImageText }));
			}
		}
	}
	if (current.length > 0) {
		for (const message of current) {
			blocks.push(...userMessageBlocks(message, { wrap: history.length > 0, images: options.images }));
		}
	} else if (history.length > 0) {
		blocks.push({ type: "text", text: "Continue from the latest tool results above." });
	}
	return finalizeBlocks(blocks, options);
}
