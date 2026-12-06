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
	buildCodexTutorRule,
	buildGeminiVisualSteerRule,
	codexTutorRuleApplies,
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
		assert.match(GEMINI_VISUAL_STEER_RULE, /never put `\$LaTeX\$` inside Mermaid arrows/);
		assert.doesNotMatch(GEMINI_VISUAL_STEER_RULE, /with `\$LaTeX\$` labels where helpful/);
		assert.match(GEMINI_VISUAL_STEER_RULE, /Never let deciding on a visual cause you to drop or skip the turn's question\/check tool call\./);
	});
});

describe("codexTutorRuleApplies & buildCodexTutorRule", () => {
	it("applies to prober, teacher, and practice for openai-codex-subscription or openai-codex-responses when tools are not overridden", () => {
		const codexModels = [
			{ provider: "openai-codex-subscription", api: "openai-codex-responses" },
			{ provider: "openai-codex-subscription", api: "openai-responses" },
			{ provider: "openai-codex", api: "openai-codex-responses" },
		];
		for (const model of codexModels) {
			for (const kind of ["prober", "teacher", "practice"] as const) {
				assert.equal(codexTutorRuleApplies(kind, model), true, `${model.provider}/${model.api} ${kind}`);
				assert.equal(codexTutorRuleApplies(kind, model, true), false, `${model.provider}/${model.api} ${kind} overridden`);
			}
		}

		const nonCodexModels = [
			{ provider: "openai", api: "openai-responses" },
			{ provider: "antigravity", api: "google-gemini-cli" },
			{ provider: "anthropic", api: "anthropic-messages" },
			{ provider: "xai-subscription", api: "openai-completions" },
		];
		for (const model of nonCodexModels) {
			for (const kind of ["prober", "teacher", "practice"] as const) {
				assert.equal(codexTutorRuleApplies(kind, model), false, `${model.provider}/${model.api} ${kind}`);
			}
		}
	});

	it("builds a concise, role-aware recency anchor and wires it into prober, teacher, and practice agents", () => {
		const teacherRule = buildCodexTutorRule("teacher");
		const teacherNoJobsRule = buildCodexTutorRule("teacher", []);
		const proberRule = buildCodexTutorRule("prober");
		const practiceRule = buildCodexTutorRule("practice");

		for (const rule of [teacherRule, proberRule, practiceRule]) {
			assert.match(rule, /## Codex tutor anchor/);
			assert.match(rule, /IAT 2027 & NEST 2027/);
			assert.match(rule, /thinking.*thinkingWhileReading/);
			assert.match(rule, /list_sessions.*list_propositions/);
		}
		assert.match(teacherRule, /`visual` \/ `demo`/);
		assert.match(teacherRule, /never `\$LaTeX\$` in arrows/);
		assert.doesNotMatch(teacherNoJobsRule, /`visual`|`demo`/);
		assert.doesNotMatch(proberRule, /\*\*Visuals\*\*/);
		assert.doesNotMatch(practiceRule, /\*\*Visuals\*\*/);

		const codexEngine = fauxEngineFor("openai-codex-subscription", "gpt-6.2-sol");
		const baseTeacher = composeInstructions("teacher");
		const baseProber = composeInstructions("prober");
		const basePractice = composeInstructions("practice");

		const teacher = createTeacherAgent(undefined, { engine: codexEngine });
		assert.equal(teacher.state.systemPrompt, `${baseTeacher}\n\n---\n\n${teacherNoJobsRule}`);

		const teacherWithJobs = createTeacherAgent(
			{ chatId: "ct1", jobs: { chatId: "ct1", jobStore: {} as never, dispatch: () => ({ id: "j1" }) as never } } as never,
			{ engine: codexEngine },
		);
		assert.equal(teacherWithJobs.state.systemPrompt, `${baseTeacher}\n\n---\n\n${teacherRule}`);

		const prober = createProberAgent({ chatId: "cp1", searchAvailable: () => false } as never, { engine: codexEngine });
		assert.equal(prober.state.systemPrompt, `${baseProber}\n\n---\n\n${proberRule}`);

		const practice = createPracticeAgent({ chatId: "cpr1", chatStore: { getChat: () => null } } as never, { engine: codexEngine });
		assert.equal(practice.state.systemPrompt, `${basePractice}\n\n---\n\n${practiceRule}`);

		const overriddenTeacher = createTeacherAgent(undefined, { engine: codexEngine, tools: {} });
		assert.equal(overriddenTeacher.state.systemPrompt, baseTeacher);
	});
});
