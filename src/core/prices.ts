/** Client-safe accounting folds. Rates and calculation live on the server,
 * using Pi's catalog and calculateCost; no copied pricing table lives here. */
import type { CallUsage, ChatRecord, JobRecord, TurnUsage } from "./contracts.ts";
import { ANTIGRAVITY_PROVIDER } from "./contracts/antigravity.ts";
import { NATIVE_SUBSCRIPTIONS } from "./contracts/subscriptions.ts";

export type CallPricer = (usage: Partial<CallUsage>, model: string) => number | null;
export interface SessionPricing {
	cost: number;
	unpriced: number;
	subscription?: number;
	subscriptionProviders?: string[];
	/** Derived at read time, keyed by the persisted turn's id. Never stored. */
	turnCosts: Record<string, number | null>;
}

export function isChatGPTPlan(model: string | undefined): boolean {
	return model?.startsWith("chatgpt:") === true;
}
export function subscriptionLabel(model: string | undefined): string | undefined {
	if (isChatGPTPlan(model)) return "ChatGPT";
	return NATIVE_SUBSCRIPTIONS.find((p) => model?.startsWith(`${p.logicalId}:`))?.label;
}
export function isSubscriptionModel(model: string | undefined): boolean { return subscriptionLabel(model) !== undefined; }
export function subscriptionLabels(models: readonly (string | undefined)[]): string[] {
	return [...new Set(models.flatMap((model) => { const label = subscriptionLabel(model); return label ? [label] : []; }))];
}

/** Absent stays absent. Long-cache precision is unknown if any write-bearing
 * step lacks the split; never silently turn that missing detail into zero. */
export function sumSteps(steps: readonly CallUsage[]): CallUsage {
	const sumIfAny = (vals: (number | undefined)[]): number | undefined =>
		vals.every((v) => v === undefined) ? undefined : vals.reduce<number>((a, v) => a + (v ?? 0), 0);
	return {
		inputTokens: sumIfAny(steps.map((s) => s.inputTokens)),
		outputTokens: sumIfAny(steps.map((s) => s.outputTokens)),
		cacheReadTokens: sumIfAny(steps.map((s) => s.cacheReadTokens)),
		cacheWriteTokens: sumIfAny(steps.map((s) => s.cacheWriteTokens)),
		cacheWrite1hTokens: steps.some((s) => (s.cacheWriteTokens ?? 0) > 0 && s.cacheWrite1hTokens === undefined)
			? undefined : sumIfAny(steps.map((s) => s.cacheWrite1hTokens)),
		reasoningTokens: sumIfAny(steps.map((s) => s.reasoningTokens)),
	};
}

/** Observed session-wide token reuse, not a prediction of cache warmth.
 * Pi's fresh input excludes both cache buckets. Weight by prompt tokens,
 * never by call percentages; writes count once (the 1h bucket is a subset).
 * Missing cache counts mean no recorded reuse, not proven cache misses.
 * Hide until positive reads exist; incomplete/invalid input cannot yield a rate.
 */
export function sessionCacheHitRate(record: Pick<ChatRecord, "turns">): number | null {
	let promptTokens = 0;
	let cacheReadTokens = 0;
	for (const turn of record.turns ?? []) {
		for (const step of turn.steps) {
			const input = step.inputTokens;
			const read = step.cacheReadTokens ?? 0;
			const write = step.cacheWriteTokens ?? 0;
			if (input === undefined || [input, read, write].some((v) => !Number.isFinite(v) || v < 0)) return null;
			promptTokens += input + read + write;
			cacheReadTokens += read;
		}
	}
	return cacheReadTokens > 0 && Number.isFinite(promptTokens)
		? cacheReadTokens / promptTokens : null;
}

export function turnCost(turn: Pick<TurnUsage, "model" | "steps">, price: CallPricer): number | null {
	if (isSubscriptionModel(turn.model) || turn.steps.length === 0) return null;
	let total = 0;
	for (const step of turn.steps) {
		const cost = price(step, turn.model);
		if (cost === null) return null;
		total += cost;
	}
	return total;
}

export function sessionCost(record: Pick<ChatRecord, "turns">, price: CallPricer): SessionPricing {
	let cost = 0;
	let unpriced = 0;
	let subscription = 0;
	const turnCosts: Record<string, number | null> = {};
	for (const turn of record.turns ?? []) {
		const dollars = turnCost(turn, price);
		turnCosts[turn.id] = dollars;
		if (isSubscriptionModel(turn.model)) subscription++;
		else if (dollars === null) unpriced++;
		else cost += dollars;
	}
	return { cost, unpriced, ...(subscription ? { subscription, subscriptionProviders: subscriptionLabels((record.turns ?? []).map((turn) => turn.model)) } : {}), turnCosts };
}

export function jobCost(job: Pick<JobRecord, "usage">, price: CallPricer): number | null {
	const usage = job.usage;
	if (!usage || isSubscriptionModel(usage.model)) return null;
	if (usage.calls && usage.calls.length === usage.steps) {
		return turnCost({ model: usage.model, steps: usage.calls }, price);
	}
	// An old one-call job is fully reconstructible from its total. For a
	// multi-call job, the server resolver decides whether aggregate pricing
	// is safe for this model (tiered models need the lost per-call sizes).
	return price(usage, usage.model);
}

export interface AcpReportedCostTotal {
	currency: string;
	amount: number;
}

export interface AcpSessionUsageSummary {
	acpTurnCount: number;
	measuredTurnCount: number;
	contextOnlyTurnCount: number;
	unmeasuredTurnCount: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	reasoningTokens: number;
	totalTokens: number;
	cacheHitRate: number | null;
	reportedCosts: AcpReportedCostTotal[];
}

export function isAntigravityTurn(turn: Pick<TurnUsage, "model">): boolean {
	return turn.model.startsWith(`${ANTIGRAVITY_PROVIDER}:`);
}

function positiveTokenCount(value: number | undefined): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function hasPositiveStepTokens(step: CallUsage): boolean {
	return [
		step.inputTokens,
		step.outputTokens,
		step.cacheReadTokens,
		step.cacheWriteTokens,
		step.reasoningTokens,
	].some((value) => typeof value === "number" && Number.isFinite(value) && value > 0);
}

/** Distinguishes measured turns (including explicit-zero ACP reports and legacy positive-token captures) from legacy all-zero unmeasured turns. */
export function hasMeasuredTurnUsage(turn: Pick<TurnUsage, "model" | "steps" | "acpUsageReported">): boolean {
	if (!isAntigravityTurn(turn)) return turn.steps.length > 0;
	if (turn.acpUsageReported === true) return true;
	return turn.steps.some(hasPositiveStepTokens);
}

/** Aggregates honest token totals, 3-way turn coverage (measured, parked context-only, legacy unmeasured), weighted cache hit rate, and currency-grouped reported costs for Antigravity ACP turns. */
export function summarizeAcpSessionUsage(turns: readonly TurnUsage[]): AcpSessionUsageSummary {
	let acpTurnCount = 0;
	let measuredTurnCount = 0;
	let contextOnlyTurnCount = 0;
	let unmeasuredTurnCount = 0;
	let inputTokens = 0;
	let outputTokens = 0;
	let cacheReadTokens = 0;
	let cacheWriteTokens = 0;
	let reasoningTokens = 0;
	const costByCurrency = new Map<string, number>();

	for (const turn of turns) {
		if (!isAntigravityTurn(turn)) continue;
		acpTurnCount++;

		if (
			turn.reportedCost &&
			typeof turn.reportedCost.amount === "number" &&
			Number.isFinite(turn.reportedCost.amount) &&
			turn.reportedCost.amount >= 0 &&
			typeof turn.reportedCost.currency === "string" &&
			turn.reportedCost.currency.trim().length > 0
		) {
			const currency = turn.reportedCost.currency.trim().toUpperCase();
			costByCurrency.set(currency, (costByCurrency.get(currency) ?? 0) + turn.reportedCost.amount);
		}

		if (!hasMeasuredTurnUsage(turn)) {
			if (turn.acpContext !== undefined) contextOnlyTurnCount++;
			else unmeasuredTurnCount++;
			continue;
		}
		measuredTurnCount++;

		for (const step of turn.steps) {
			inputTokens += positiveTokenCount(step.inputTokens);
			outputTokens += positiveTokenCount(step.outputTokens);
			cacheReadTokens += positiveTokenCount(step.cacheReadTokens);
			cacheWriteTokens += positiveTokenCount(step.cacheWriteTokens);
			reasoningTokens += positiveTokenCount(step.reasoningTokens);
		}
	}

	const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
	const promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
	const cacheHitRate =
		measuredTurnCount > 0 && promptTokens > 0
			? cacheReadTokens > 0
				? cacheReadTokens / promptTokens
				: 0
			: null;

	const reportedCosts: AcpReportedCostTotal[] = [...costByCurrency.entries()].map(([currency, amount]) => ({
		currency,
		amount,
	}));

	return {
		acpTurnCount,
		measuredTurnCount,
		contextOnlyTurnCount,
		unmeasuredTurnCount,
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		reasoningTokens,
		totalTokens,
		cacheHitRate,
		reportedCosts,
	};
}

export const CODEX_PROVIDER = "openai-codex-subscription";

export interface ProviderTurnSummary {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	reasoningTokens: number;
	totalTokens: number;
	hasMeasuredUsage: boolean;
}

export interface CodexSessionUsageSummary {
	turnCount: number;
	measuredTurnCount: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	reasoningTokens: number;
	totalTokens: number;
	cacheHitRate: number | null;
}

export function isCodexTurn(turn: Pick<TurnUsage, "model">): boolean {
	return turn.model.startsWith(`${CODEX_PROVIDER}:`);
}

function hasMeasuredStepCounts(step: CallUsage): boolean {
	return [
		step.inputTokens,
		step.outputTokens,
		step.cacheReadTokens,
		step.cacheWriteTokens,
		step.reasoningTokens,
	].some((value) => typeof value === "number" && Number.isFinite(value) && value >= 0);
}

function hasFinitePromptCounts(step: CallUsage): boolean {
	const input = step.inputTokens;
	const read = step.cacheReadTokens ?? 0;
	const write = step.cacheWriteTokens ?? 0;
	return input !== undefined && [input, read, write].every((v) => Number.isFinite(v) && v >= 0);
}

/** Summarizes token counts for a single turn (reasoning is a subset of outputTokens). */
export function codexTurnSummary(turn: TurnUsage): ProviderTurnSummary {
	let inputTokens = 0;
	let outputTokens = 0;
	let cacheReadTokens = 0;
	let cacheWriteTokens = 0;
	let reasoningTokens = 0;

	const hasMeasuredUsage = turn.steps.length > 0 && turn.steps.some(hasMeasuredStepCounts);
	if (hasMeasuredUsage) {
		for (const step of turn.steps) {
			inputTokens += positiveTokenCount(step.inputTokens);
			outputTokens += positiveTokenCount(step.outputTokens);
			cacheReadTokens += positiveTokenCount(step.cacheReadTokens);
			cacheWriteTokens += positiveTokenCount(step.cacheWriteTokens);
			reasoningTokens += positiveTokenCount(step.reasoningTokens);
		}
	}

	return {
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		reasoningTokens,
		totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
		hasMeasuredUsage,
	};
}

/** Aggregates token totals and weighted cache hit rate strictly for OpenAI Codex turns. */
export function summarizeCodexSessionUsage(turns: readonly TurnUsage[]): CodexSessionUsageSummary {
	let turnCount = 0;
	let measuredTurnCount = 0;
	let inputTokens = 0;
	let outputTokens = 0;
	let cacheReadTokens = 0;
	let cacheWriteTokens = 0;
	let reasoningTokens = 0;
	let allStepsFinite = true;

	for (const turn of turns) {
		if (!isCodexTurn(turn)) continue;
		turnCount++;

		const summary = codexTurnSummary(turn);
		if (!summary.hasMeasuredUsage) continue;
		measuredTurnCount++;

		inputTokens += summary.inputTokens;
		outputTokens += summary.outputTokens;
		cacheReadTokens += summary.cacheReadTokens;
		cacheWriteTokens += summary.cacheWriteTokens;
		reasoningTokens += summary.reasoningTokens;

		if (allStepsFinite && !turn.steps.every(hasFinitePromptCounts)) {
			allStepsFinite = false;
		}
	}

	const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
	const promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
	const cacheHitRate =
		measuredTurnCount > 0 && allStepsFinite && promptTokens > 0 && Number.isFinite(promptTokens)
			? cacheReadTokens / promptTokens
			: null;

	return {
		turnCount,
		measuredTurnCount,
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		reasoningTokens,
		totalTokens,
		cacheHitRate,
	};
}
