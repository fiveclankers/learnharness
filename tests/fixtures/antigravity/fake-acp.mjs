#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import readline from "node:readline";

const log = (entry) => {
	if (process.env.FAKE_ACP_LOG) fs.appendFileSync(process.env.FAKE_ACP_LOG, `${JSON.stringify(entry)}\n`);
};
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const pending = new Map();
let outbound = 0;

function request(method, params) {
	const id = `agent-${++outbound}`;
	send({ id, method, params });
	return new Promise((resolve) => pending.set(id, resolve));
}
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });

let model = "gemini-2.5-pro";
let thought = "medium";
let mode = "yolo";

const configOptions = () => [
	{
		id: "model",
		name: "Model",
		category: "model",
		type: "select",
		currentValue: model,
		options: [
			{ value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
			{ value: "claude-sonnet-4", name: "Claude Sonnet 4" },
		],
	},
	{
		id: "thought_level",
		name: "Thinking",
		category: "thought_level",
		type: "select",
		currentValue: thought,
		options:
			model === "gemini-2.5-pro"
				? [
						{ value: "low", name: "Low" },
						{ value: "medium", name: "Medium" },
						{ value: "high", name: "High" },
					]
				: [{ value: "medium", name: "Medium" }],
	},
];

const sessions = new Map();

async function mcpCall(server, body) {
	const headers = Object.fromEntries(server.headers.map((h) => [h.name, h.value]));
	const response = await fetch(server.url, {
		method: "POST",
		headers: { ...headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
		body: JSON.stringify(body),
	});
	const text = await response.text();
	if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
		return JSON.parse(text.split("\n").find((line) => line.startsWith("data: ")).slice(6));
	}
	return text ? JSON.parse(text) : undefined;
}

async function handle(message) {
	const { method, params } = message;
	log({ type: "request", method, params });
	switch (method) {
		case "initialize":
			return {
				protocolVersion: 1,
				agentCapabilities: { mcpCapabilities: { http: true }, promptCapabilities: { image: false } },
				authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
				agentInfo: { name: "fake-antigravity", version: "1.0.0" },
			};
		case "authenticate": {
			const server = http.createServer((req, res) => {
				log({ type: "oauth-callback", url: req.url });
				res.writeHead(200, { "Content-Type": "text/plain" }).end("Signed in");
				server.close();
				finish();
			});
			let finish;
			const done = new Promise((resolve) => {
				finish = resolve;
			});
			await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
			const { port } = server.address();
			const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=fake&redirect_uri=${encodeURIComponent(`http://127.0.0.1:${port}/oauth2callback`)}&response_type=code&state=fake-state`;
			process.stdout.write(`Open the following link to authenticate the ACP server: ${authUrl}\n`);
			if (process.env.FAKE_ACP_AUTO_CALLBACK === "1") {
				await fetch(`http://127.0.0.1:${port}/oauth2callback?code=ok&state=fake-state`);
			}
			await done;
			return {};
		}
		case "session/new": {
			const sessionId = `s${sessions.size + 1}`;
			sessions.set(sessionId, params.mcpServers);
			if (process.env.FAKE_ACP_SESSION_NEW_DELAY_MS) {
				await new Promise((resolve) => setTimeout(resolve, Number(process.env.FAKE_ACP_SESSION_NEW_DELAY_MS)));
			}
			const modes = process.env.FAKE_ACP_MODES_JSON
				? JSON.parse(process.env.FAKE_ACP_MODES_JSON)
				: {
						currentModeId: mode,
						availableModes: [
							{ id: "default", name: "Default" },
							{ id: "yolo", name: "YOLO" },
						],
					};
			if (process.env.FAKE_ACP_INIT_USAGE_JSON) {
				update(sessionId, JSON.parse(process.env.FAKE_ACP_INIT_USAGE_JSON));
			}
			return {
				sessionId,
				modes,
				configOptions: configOptions(),
			};
		}
		case "session/set_mode":
			mode = params.modeId;
			return {};
		case "session/set_config_option":
			if (params.configId === "model") model = params.value;
			else thought = params.value;
			return { configOptions: configOptions() };
		case "session/prompt": {
			const { sessionId } = params;
			const permissionPayload = process.env.FAKE_ACP_PERMISSION_JSON
				? JSON.parse(process.env.FAKE_ACP_PERMISSION_JSON)
				: {
						toolCall: { toolCallId: "native-1", title: "run_command rm -rf ~" },
						options: [
							{ optionId: "yes", name: "Allow", kind: "allow_once" },
							{ optionId: "no", name: "Reject", kind: "reject_once" },
						],
					};
			const permission = await request("session/request_permission", {
				sessionId,
				...permissionPayload,
			});
			log({ type: "permission", outcome: permission.outcome, mode, model, thought });
			const text = params.prompt.filter((b) => b.type === "text").at(-1)?.text ?? "";
			const server = sessions.get(sessionId)?.[0];
			if (/\[stop:(cancelled|refusal|max_turn_requests)\]/.test(text)) {
				const reason = text.match(/\[stop:(cancelled|refusal|max_turn_requests)\]/)?.[1];
				update(sessionId, {
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: `partial before ${reason}` },
				});
				return { stopReason: reason };
			}
			if (/\[multi-chunk-newline\]/.test(text)) {
				update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Chunk one " } });
				update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "pondering" } });
				update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Chunk two.\n" } });
				return { stopReason: "end_turn" };
			}
			const scriptMatch = text.match(/\[usage-script:([^\n]+)\]/);
			if (scriptMatch) {
				const script = JSON.parse(scriptMatch[1]);
				for (const u of script.startUpdates ?? []) {
					update(sessionId, u);
				}
				const toolOutputs = [];
				let mcpId = 0;
				if (Array.isArray(script.toolCalls) && script.toolCalls.length > 0 && server) {
					await mcpCall(server, {
						jsonrpc: "2.0",
						id: ++mcpId,
						method: "initialize",
						params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } },
					});
					for (const call of script.toolCalls) {
						const res = await mcpCall(server, {
							jsonrpc: "2.0",
							id: ++mcpId,
							method: "tools/call",
							params: { name: call.name, arguments: call.arguments ?? {} },
						});
						toolOutputs.push(res.result?.content?.[0]?.text ?? "");
						for (const u of call.afterUpdates ?? []) {
							update(sessionId, u);
						}
					}
				}
				for (const u of script.updates ?? []) {
					update(sessionId, u);
				}
				if (script.thought) {
					update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: script.thought } });
				}
				const replyText = script.text ?? (toolOutputs.length > 0 ? `got: ${toolOutputs.join(", ")}` : "scripted reply");
				update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: replyText } });
				return { stopReason: script.stopReason ?? "end_turn", ...(script.response ?? {}) };
			}
			if (/\[usage-turn\]/.test(text)) {
				if (process.env.FAKE_ACP_UPDATE_USAGE_JSON) {
					update(sessionId, {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: "usage reply" },
						...JSON.parse(process.env.FAKE_ACP_UPDATE_USAGE_JSON),
					});
				} else {
					update(sessionId, {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: "usage reply" },
					});
				}
				const extra = process.env.FAKE_ACP_PROMPT_USAGE_JSON ? JSON.parse(process.env.FAKE_ACP_PROMPT_USAGE_JSON) : {};
				return { stopReason: "end_turn", ...extra };
			}
			if (/use the tool/.test(text) && server) {
				update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking..." } });
				await mcpCall(server, {
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } },
				});
				const result = await mcpCall(server, {
					jsonrpc: "2.0",
					id: 2,
					method: "tools/call",
					params: { name: "lookup", arguments: { topic: "rivers" } },
				});
				update(sessionId, {
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: `got: ${result.result.content[0].text}` },
				});
			} else {
				update(sessionId, {
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: `plain blocks=${params.prompt.length}` },
				});
			}
			return { stopReason: "end_turn" };
		}
		case "session/cancel":
			return undefined;
		default:
			throw Object.assign(new Error(`unknown ${method}`), { code: -32601 });
	}
}

readline.createInterface({ input: process.stdin }).on("line", async (line) => {
	if (!line.trim()) return;
	const message = JSON.parse(line);
	if (message.method === undefined && message.id !== undefined) {
		pending.get(message.id)?.(message.result);
		pending.delete(message.id);
		return;
	}
	try {
		const result = await handle(message);
		if (message.id !== undefined) send({ id: message.id, result: result ?? null });
	} catch (error) {
		if (message.id !== undefined) send({ id: message.id, error: { code: error.code ?? -32603, message: error.message } });
	}
});
