import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { createFauxCore } from "@earendil-works/pi-ai";
import type { PiEngine } from "../src/agent/models.ts";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lh-visual-steering-"));
process.env.LH_DATA_DIR = path.join(scratch, "data");
process.env.LH_AUTH_FILE = path.join(scratch, "auth.json");
after(() => {
	fs.rmSync(scratch, { recursive: true, force: true });
});

const {
	GEMINI_VISUAL_STEER_RULE,
	buildGeminiVisualSteerRule,
	composeInstructions,
	createPracticeAgent,
	createProberAgent,
	createTeacherAgent,
	visualSteerApplies,
} = await import("../src/agent/teacher-agent.ts");

function fauxEngineFor(provider: string, id: string): PiEngine {
	const faux = createFauxCore({ provider, models: [{ id }] });
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}

describe("visualSteerApplies", () => {
	it("returns true only for teacher + Google/Gemini models when tools are not overridden", () => {
		const enabledModels = [
			{ provider: "antigravity", id: "gemini-4-hydrogen" },
			{ provider: "google", id: "gemini-2.5-pro" },
			{ provider: "google-vertex", id: "gemini-2.5-flash" },
			{ provider: "openrouter", id: "google/gemini-2.5-pro" },
			{ provider: "opencode-go", id: "gemini-4-argon" },
		];
		for (const model of enabledModels) {
			assert.equal(visualSteerApplies("teacher", model), true, `${model.provider}/${model.id} teacher`);
			assert.equal(visualSteerApplies("teacher", model, true), false, `${model.provider}/${model.id} overridden`);
			assert.equal(visualSteerApplies("prober", model), false, `${model.provider}/${model.id} prober`);
			assert.equal(visualSteerApplies("practice", model), false, `${model.provider}/${model.id} practice`);
		}

		const disabledModels = [
			{ provider: "antigravity", id: "claude-sonnet-4" },
			{ provider: "openai", id: "gpt-6.2" },
			{ provider: "anthropic", id: "claude-opus-5-5" },
			{ provider: "openrouter", id: "z-ai/glm-5.3-flash" },
		];
		for (const model of disabledModels) {
			assert.equal(visualSteerApplies("teacher", model), false, `${model.provider}/${model.id} teacher`);
			assert.equal(visualSteerApplies("prober", model), false, `${model.provider}/${model.id} prober`);
			assert.equal(visualSteerApplies("practice", model), false, `${model.provider}/${model.id} practice`);
		}
	});
});

describe("teacher visual steering prompt composition", () => {
	it("appends tool-aware visual steering at the tail of teacher systemPrompt for Gemini/Antigravity only", () => {
		const baseTeacher = composeInstructions("teacher");
		const mermaidOnlySteer = buildGeminiVisualSteerRule([]);

		assert.ok(GEMINI_VISUAL_STEER_RULE.includes("`visual`") && GEMINI_VISUAL_STEER_RULE.includes("`demo`"));
		assert.ok(!mermaidOnlySteer.includes("`visual`") && !mermaidOnlySteer.includes("`demo`"));

		const agyTeacher = createTeacherAgent(undefined, { engine: fauxEngineFor("antigravity", "gemini-4-hydrogen") });
		assert.equal(agyTeacher.state.systemPrompt, `${baseTeacher}\n\n---\n\n${mermaidOnlySteer}`);

		const agyTeacherWithJobs = createTeacherAgent(
			{ chatId: "t1", jobs: { chatId: "t1", jobStore: {} as never, dispatch: () => ({ id: "j1" }) as never } } as never,
			{ engine: fauxEngineFor("antigravity", "gemini-4-hydrogen") },
		);
		assert.equal(agyTeacherWithJobs.state.systemPrompt, `${baseTeacher}\n\n---\n\n${GEMINI_VISUAL_STEER_RULE}`);

		const googleTeacher = createTeacherAgent(undefined, { engine: fauxEngineFor("google", "gemini-2.5-pro") });
		assert.equal(googleTeacher.state.systemPrompt, `${baseTeacher}\n\n---\n\n${mermaidOnlySteer}`);

		const overriddenTeacher = createTeacherAgent(undefined, {
			engine: fauxEngineFor("antigravity", "gemini-4-hydrogen"),
			tools: {},
		});
		assert.equal(overriddenTeacher.state.systemPrompt, baseTeacher);

		const openaiTeacher = createTeacherAgent(undefined, { engine: fauxEngineFor("openai", "gpt-6.2") });
		assert.equal(openaiTeacher.state.systemPrompt, baseTeacher);

		const agyProber = createProberAgent({ chatId: "p1", searchAvailable: () => false } as never, {
			engine: fauxEngineFor("antigravity", "gemini-4-hydrogen"),
		});
		assert.equal(agyProber.state.systemPrompt.includes("## Visual intuition check"), false);

		const agyPractice = createPracticeAgent({ chatId: "pr1", chatStore: { getChat: () => null } } as never, {
			engine: fauxEngineFor("antigravity", "gemini-4-hydrogen"),
		});
		assert.equal(agyPractice.state.systemPrompt.includes("## Visual intuition check"), false);
	});

	it("includes Pele+Temml mermaid LaTeX, visual discernment table, rich code block guidance, and quiz-vs-artifact guidance", () => {
		const teacherPrompt = composeInstructions("teacher");
		assert.match(teacherPrompt, /Pele \+ Temml/);
		assert.match(teacherPrompt, /Visual discernment — pick the right medium \(or none\)/);
		assert.match(teacherPrompt, /Inline `smiles`.*when `smiles` blocks are enabled in your instructions/);
		assert.match(teacherPrompt, /Inline `tikz`.*when `tikz` blocks are enabled in your instructions/);
		assert.match(teacherPrompt, /when `smiles` or `tikz` rich code blocks are enabled in your instructions/);
		assert.match(teacherPrompt, /No visual/);
		assert.match(teacherPrompt, /`quiz` ends the turn immediately/);
		assert.match(teacherPrompt, /Never fire a figure-dependent `quiz` or `explain` check until the `visual`\/`demo` has actually arrived/);
		assert.match(GEMINI_VISUAL_STEER_RULE, /when enabled in your instructions, inline `smiles`.*and `tikz`/);
		assert.match(buildGeminiVisualSteerRule([]), /when enabled in your instructions, inline `smiles`.*and `tikz`/);
	});
});
