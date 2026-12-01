import type { AssistantMessage, ImageContent, Message, TextContent, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";

export type PromptBlock = TextContent | ImageContent;

const PREAMBLE = [
	"The conversation so far is reproduced below, oldest first. Earlier messages and tool exchanges are prefixed with bracketed headers ([user], [assistant], [tool call <name>], [tool result <name>]).",
	"Treat it as your own conversation history: continue as the assistant. Do not echo these bracketed transcript headers or emit XML tool tags; invoke tools natively.",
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

function assistantBlock(message: AssistantMessage): PromptBlock | undefined {
	const lines: string[] = [];
	for (const part of message.content) {
		if (part.type === "text" && part.text.trim()) {
			lines.push(`[assistant]\n${part.text}`);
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
