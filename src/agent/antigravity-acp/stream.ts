import { createHash, randomUUID } from "node:crypto";
import type { Api, AssistantMessage, Model, SimpleStreamOptions, StreamFunction } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { offerWorkerContinuation } from "../worker-request-admission.ts";
import { antigravityErrorMessage, openAntigravitySession } from "./acp-client.ts";
import { ANTIGRAVITY_UNAVAILABLE, RUN_IDLE_TIMEOUT_MS } from "./constants.ts";
import { startMcpBridge, type BridgeTool } from "./mcp-bridge.ts";
import { createRun, findRun, StepWriter, type AntigravityRun, type ParkOfferHandler } from "./run.ts";
import { antigravityAbortController, antigravityAvailable, antigravityBackgroundAllowed, antigravityBinary, antigravityModel } from "./state.ts";
import { renderTranscript } from "./transcript.ts";

function runKey(sessionId: string | undefined): string {
	return sessionId ? `session:${sessionId}` : `anon:${randomUUID()}`;
}

function makeParkOffer(run: AntigravityRun, rawSignal: AbortSignal | undefined): ParkOfferHandler {
	return (message: AssistantMessage, parkGen: number) => {
		offerWorkerContinuation(rawSignal, {
			message,
			handoff: (owner) => {
				if (run.closed || !run.parked || !run.generationMatches(parkGen)) return undefined;
				run.setCancellation(owner, () => {
					if (!run.closed && run.parked && run.generationMatches(parkGen)) {
						run.close();
					}
				});
				return () => {
					if (!run.closed && run.parked && run.generationMatches(parkGen)) {
						run.close();
					}
				};
			},
		});
	};
}

function wireTurnHooks(
	run: AntigravityRun,
	writer: StepWriter,
	background: boolean,
	rawSignal: AbortSignal | undefined,
): { controller: AbortController } {
	const { controller, release } = antigravityAbortController(background);
	const onUserAbort = () => {
		if (writer.ended) return;
		controller.abort("aborted");
	};
	rawSignal?.addEventListener("abort", onUserAbort, { once: true });

	const onActiveAbort = () => {
		if (!writer.ended) {
			run.fail(
				rawSignal?.aborted ? "Request was aborted" : "Antigravity was disabled.",
				rawSignal?.aborted ? "aborted" : "error",
			);
		} else if (run.parked) {
			run.close();
		}
	};
	run.setCancellation(controller.signal, onActiveAbort);

	const onTurnEnd = () => {
		rawSignal?.removeEventListener("abort", onUserAbort);
		if (run.parked) {
			const parkGen = run.currentGeneration;
			run.setCancellation(rawSignal, () => {
				if (run.parked && run.generationMatches(parkGen)) {
					run.close();
				}
			});
		} else {
			run.clearCancellation();
		}
	};
	writer.onEnd(onTurnEnd);
	writer.out.result().finally(() => {
		rawSignal?.removeEventListener("abort", onUserAbort);
		release();
	}).catch(() => {});

	return { controller };
}

export function streamAntigravity(purpose: () => boolean): StreamFunction<Api, SimpleStreamOptions> {
	return (model: Model<Api>, context, options) => {
		const writer = new StepWriter(model);
		const rawSignal = options?.signal;
		if (rawSignal?.aborted) {
			writer.fail("aborted", "Request was aborted");
			return writer.out;
		}

		try {
			const background = purpose();
			const binary = antigravityBinary();
			const liveModel = antigravityModel(model.id) ?? model;
			if (!antigravityAvailable() || !binary) {
				writer.fail("error", ANTIGRAVITY_UNAVAILABLE);
				return writer.out;
			}
			if (background && !antigravityBackgroundAllowed()) {
				writer.fail("error", "Background use is disabled for Antigravity.");
				return writer.out;
			}

			const tools = getCurrentTools(context.messages);
			const bridgeTools: BridgeTool[] = tools.map((t) => ({
				name: t.name,
				description: t.description,
				inputSchema: t.parameters as BridgeTool["inputSchema"],
			}));
			const level = typeof options?.reasoning === "string" ? options.reasoning : undefined;
			const systemPrompt = getCurrentSystemPrompt(context.messages) ?? "";
			const signature = createHash("sha256")
				.update(
					JSON.stringify({
						modelId: liveModel.id,
						level: level ?? null,
						systemPrompt,
						tools: bridgeTools.map((t) => ({
							name: t.name,
							description: t.description,
							inputSchema: t.inputSchema,
						})),
					}),
				)
				.digest("base64");
			const key = runKey(options?.sessionId);
			const images = liveModel.input.includes("image");

			const existing = findRun(key);
			const resumePlan = existing?.planResume(context.messages, signature, images);
			if (existing && resumePlan) {
				wireTurnHooks(existing, writer, background, rawSignal);
				existing.resume(writer, context.messages, resumePlan, background, makeParkOffer(existing, rawSignal));
				return writer.out;
			}

			if (existing && existing.canContinueIdle(context.messages, signature)) {
				wireTurnHooks(existing, writer, background, rawSignal);
				existing.continueIdle(writer, context.messages, images, background, makeParkOffer(existing, rawSignal));
				return writer.out;
			}

			const run = createRun({ key, signature, tools: bridgeTools, idleMs: RUN_IDLE_TIMEOUT_MS, background });
			run.attach(writer, context.messages, background, makeParkOffer(run, rawSignal));
			const { controller } = wireTurnHooks(run, writer, background, rawSignal);

			void (async () => {
				try {
					if (bridgeTools.length > 0) {
						const bridge = await startMcpBridge({
							tools: () => run.tools,
							call: (req) => run.onBridgeCall(req),
						});
						if (run.closed || run.initSignal.aborted || controller.signal.aborted || rawSignal?.aborted) {
							void bridge.close();
							if (!writer.ended) {
								run.fail(
									rawSignal?.aborted ? "Request was aborted" : "Antigravity was disabled.",
									rawSignal?.aborted ? "aborted" : "error",
								);
							}
							return;
						}
						run.bridge = bridge;
					}
					const session = await openAntigravitySession(run, {
						binary,
						model: liveModel,
						level,
						systemPrompt,
						signal: controller.signal,
					});
					if (run.closed || run.initSignal.aborted || controller.signal.aborted || rawSignal?.aborted) {
						session.dispose();
						if (!writer.ended) {
							run.fail(
								rawSignal?.aborted ? "Request was aborted" : "Antigravity was disabled.",
								rawSignal?.aborted ? "aborted" : "error",
							);
						}
						return;
					}
					run.session = session;
					const prompt = renderTranscript(context.messages, { images });
					session.start(prompt);
				} catch (error) {
					run.fail(antigravityErrorMessage(error), rawSignal?.aborted || controller.signal.aborted ? "aborted" : "error");
				}
			})();
		} catch (error) {
			writer.fail(rawSignal?.aborted ? "aborted" : "error", antigravityErrorMessage(error));
		}

		return writer.out;
	};
}
