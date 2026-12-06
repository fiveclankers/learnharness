"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
	ANTIGRAVITY_PROVIDER,
	CLAUDE_CODE_PROVIDER,
	CODEX_PROVIDER,
	codexTurnSummary,
	hasMeasuredTurnUsage,
	isAntigravityTurn,
	isCodexQuotaResponse,
	isCodexTurn,
	sessionCacheHitRate,
	subscriptionLabels,
	subscriptionLabel,
	summarizeAcpSessionUsage,
	summarizeCodexSessionUsage,
	type cliContextWindowOf,
	type CodexQuotaResponse,
	type SessionPricing,
	type TurnUsage,
} from "@/src/core";
import { formatCurrencyAmount, formatResetCountdown, formatTokens, formatUsd, planCostLabel, prettyModel } from "@/components/usage-format";
import { ModelControl, catalogLimits, useModelCatalog } from "@/components/model-picker";
import { usePopoverDismiss } from "@/components/popover-dismiss";
import { INTERACTION_LAYER_Z_BASE } from "@/components/host-dialog";

interface AntigravityQuotaWindowView {
	id: string;
	kind: "session" | "weekly" | "monthly" | "other";
	label: string;
	usedPercent: number;
	remainingPercent: number;
	resetsAt?: string;
}

interface AntigravityQuotaView {
	available: boolean;
	source: "bridge" | "cli" | "none";
	accountId: string;
	accountLabel: string;
	windows: AntigravityQuotaWindowView[];
	fetchedAt: string | null;
	stale: boolean;
	error: string | null;
}

function isAntigravityQuotaResponse(value: unknown): value is AntigravityQuotaView {
	if (!value || typeof value !== "object") return false;
	const v = value as Record<string, unknown>;
	return typeof v.available === "boolean" && Array.isArray(v.windows) && typeof v.stale === "boolean";
}

type ActiveQuotaProvider = "antigravity" | "openai-codex";

type QuotaState =
	| { provider: "antigravity"; data: AntigravityQuotaView | null; loading: boolean; error: string | null }
	| { provider: "openai-codex"; data: CodexQuotaResponse | null; loading: boolean; error: string | null };

interface QuotaWindowDisplay {
	id: string;
	label: string;
	remainingPercent: number;
	resetsAt?: string;
}

function QuotaLimitsSection({
	prefix,
	subtitle,
	sourceBadge,
	loading,
	error,
	available,
	stale,
	accountLabel,
	windows,
	hasPayload,
	onRefresh,
}: {
	prefix: "antigravity" | "codex";
	subtitle?: string;
	sourceBadge?: string;
	loading: boolean;
	error: string | null;
	available: boolean;
	stale: boolean;
	accountLabel: string | null | undefined;
	windows: QuotaWindowDisplay[];
	hasPayload: boolean;
	onRefresh: () => void;
}) {
	return (
		<div data-testid={`${prefix}-quota-section`} className="mt-2.5 border-t pt-2">
			<div className="mb-1.5 flex items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-1.5">
					<span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
						Account limits
					</span>
					{sourceBadge && (
						<span data-testid={`${prefix}-quota-source`} className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
							{sourceBadge}
						</span>
					)}
					{stale && (
						<span data-testid={`${prefix}-quota-stale`} className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
							Stale
						</span>
					)}
				</div>
				<button
					type="button"
					data-testid={`${prefix}-quota-refresh`}
					onClick={onRefresh}
					disabled={loading}
					className="shrink-0 text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline disabled:opacity-50"
				>
					{loading ? "Refreshing…" : "Refresh"}
				</button>
			</div>
			{subtitle && (
				<div data-testid={`${prefix}-quota-subtitle`} className="mb-1 truncate text-[11px] text-muted-foreground/80">
					{subtitle}
				</div>
			)}
			{available && accountLabel && (
				<div data-testid={`${prefix}-quota-account`} className="mb-1.5 truncate text-[11px] text-muted-foreground/80">
					{accountLabel}
				</div>
			)}
			{loading && !hasPayload && !error ? (
				<p data-testid={`${prefix}-quota-loading`} className="text-muted-foreground">
					Checking limits…
				</p>
			) : error || (hasPayload && !available) ? (
				<div data-testid={`${prefix}-quota-unavailable`} title={error ?? undefined} className="text-muted-foreground">
					<span>Limits unavailable</span>
					{error && (
						<p className="mt-0.5 text-[11px] text-muted-foreground/80">{error}</p>
					)}
				</div>
			) : hasPayload && windows.length === 0 ? (
				<p data-testid={`${prefix}-quota-unavailable`} className="text-muted-foreground">
					Limits unavailable
				</p>
			) : hasPayload && windows.length > 0 ? (
				<ul data-testid={`${prefix}-quota-windows`} className="flex flex-col gap-2">
					{windows.map((w) => {
						const pct = Number.isFinite(w.remainingPercent)
							? Math.max(0, Math.min(100, Math.round(w.remainingPercent)))
							: 0;
						const resetText = formatResetCountdown(w.resetsAt);
						return (
							<li key={w.id} data-testid={`${prefix}-quota-window-${w.id}`} className="flex flex-col gap-1">
								<div className="flex items-center justify-between gap-2">
									<span className="truncate text-muted-foreground">{w.label}</span>
									<span className="shrink-0 tabular-nums text-card-foreground">{pct}% left</span>
								</div>
								<div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
									<div
										role="progressbar"
										aria-label={w.label}
										aria-valuemin={0}
										aria-valuemax={100}
										aria-valuenow={pct}
										className="h-full rounded-full bg-foreground/60 transition-all"
										style={{ width: `${pct}%` }}
									/>
								</div>
								{resetText && (
									<span className="text-[11px] text-muted-foreground/80">resets {resetText}</span>
								)}
							</li>
						);
					})}
				</ul>
			) : null}
		</div>
	);
}

function hasValidReportedCost(cost: TurnUsage["reportedCost"]): cost is { amount: number; currency: string } {
	return (
		Boolean(cost) &&
		typeof cost!.amount === "number" &&
		Number.isFinite(cost!.amount) &&
		cost!.amount >= 0 &&
		typeof cost!.currency === "string" &&
		cost!.currency.trim().length > 0
	);
}

export function formatContextMeasurement(tokens: number | null, limit: number | null): string {
	const numerator = tokens === null ? "?" : formatTokens(tokens);
	return limit === null ? numerator : `${numerator} / ${formatTokens(limit)}`;
}

/** CLI aliases have no global catalog limit: only this session's matching
 * response can supply a denominator. Antigravity prefers a live session window
 * and falls back to the catalog limit. Other providers keep their catalog join. */
export function contextLimitForModel(model: string | undefined, limits: ReadonlyMap<string, number> | undefined,
	cliWindow: ReturnType<typeof cliContextWindowOf> = null): number | null {
	if (!model) return null;
	if (model.startsWith(`${CLAUDE_CODE_PROVIDER}:`)) return cliWindow?.model === model ? cliWindow.tokens : null;
	if (model.startsWith(`${ANTIGRAVITY_PROVIDER}:`)) return cliWindow?.model === model ? cliWindow.tokens : (limits?.get(model) ?? null);
	return limits?.get(model) ?? null;
}

/**
 * The below-composer stats bar (wave 4 observability): the session's
 * money/context footprint as one quiet row beneath the composer —
 * LEFT-aligned: context window + session cost; RIGHT-aligned: model +
 * thinking level. Clicking the left side opens the per-turn detail popover.
 *
 *  Pre-chat views (home, /chat/new) render NO left side at all (owner,
 *  wave 7 sweep: the knowledge-context budget slider that used to live
 *  there died with the injection; a "— · —" summary over an empty
 *  popover is pure noise) — the dictation strip's middle simply widens.
 *
 * Spending arrives already priced by the server through Pi's catalog and
 * calculator. Missing cost stays "—", never fake zero. Context is a separate
 * completed-conversation measurement, never a money-log/summarizer fold or
 * transcript estimate. Its denominator follows the selected model, from the
 * catalog or the session's CLI report; model changes preserve the numerator.
 * Successful compaction clears the numerator and any old CLI report.
 */
export function StatsBar({
	turns,
	contextTokens = null,
	cliContextWindow = null,
	pricing,
	dictationSlot,
	chatId,
	leadingSlot,
	onModelChange,
}: {
	turns: TurnUsage[];
	contextTokens?: number | null;
	cliContextWindow?: ReturnType<typeof cliContextWindowOf>;
	pricing?: SessionPricing;
	/** The bound session (per-session models, owner 2026-09-28): present
	 *  on the in-session bar — the model control binds THE SESSION'S own
	 *  record; absent on the draft surfaces, where it binds the strong
	 *  slot (the new-session default). */
	chatId?: string;
	/** The same effective identity the visible model control owns. */
	onModelChange?: (model: string | undefined) => void;
	/** The dictation strip (STT wave, 2026-09-17): the row's middle is dead
	 *  space between the session data and the model control — the mic
	 *  button lives there, and while recording the meter unfurls to fill
	 *  whatever width the row has (owner placement). */
	dictationSlot?: ReactNode;
	/** The row's LEFT edge (practice sessions, 2026-10-04): the home
	 *  composer's teach | practice switch rides here — before the session
	 *  data (which renders nothing pre-chat on that surface). */
	leadingSlot?: ReactNode;
}) {
	const [open, setOpen] = useState(false);
	const [selectedModel, setSelectedModel] = useState<string | undefined>();
	const modelChanged = useCallback((model: string | undefined) => {
		setSelectedModel(model);
		onModelChange?.(model);
	}, [onModelChange]);
	const activeModel = selectedModel ?? turns.at(-1)?.model;
	const activeQuotaProvider: ActiveQuotaProvider | null =
		activeModel?.startsWith(`${ANTIGRAVITY_PROVIDER}:`) === true
			? "antigravity"
			: activeModel?.startsWith(`${CODEX_PROVIDER}:`) === true
				? "openai-codex"
				: null;
	// Same dropdown discipline as the model control (owner, df4433f treatment,
	// stats round 1): close on any pointerdown outside the bar or on Escape.
	const barRef = useRef<HTMLDivElement>(null);
	const panelRef = useRef<HTMLDivElement>(null);
	const canOpen = !!(chatId || turns.length > 0 || activeQuotaProvider !== null);
	const popupLayer = usePopoverDismiss(barRef, open && canOpen, () => setOpen(false), { layerRootRef: panelRef });
	// The picker reports its effective selection. CLI windows are session-
	// scoped; unknown metadata always means usage-only, never a guessed maximum.
	const { catalog } = useModelCatalog();
	const limits = useMemo(() => (catalog ? catalogLimits(catalog) : undefined), [catalog]);
	const limit = contextLimitForModel(selectedModel, limits, cliContextWindow);
	const contextLabel = formatContextMeasurement(contextTokens, limit);
	const cacheHitRate = useMemo(() => sessionCacheHitRate({ turns }), [turns]);
	const acpSummary = useMemo(() => summarizeAcpSessionUsage(turns), [turns]);
	const codexSummary = useMemo(() => summarizeCodexSessionUsage(turns), [turns]);
	const { cost = 0, unpriced = turns.length, subscription = 0 } = pricing ?? {};
	// Honest cost: show dollars only when at least one turn priced;
	// otherwise "—" (never a fake $0.0000).
	const pricedCount = turns.length - unpriced - subscription;
	const providers = pricing?.subscriptionProviders ?? subscriptionLabels(turns.map((turn) => turn.model));
	const hasAntigravity = acpSummary.acpTurnCount > 0;
	const hasClaudeCode = turns.some((turn) => turn.model.startsWith(`${CLAUDE_CODE_PROVIDER}:`));
	const usdReported = acpSummary.reportedCosts.find((entry) => entry.currency === "USD")?.amount;
	const nonUsdReported = acpSummary.reportedCosts
		.filter((entry) => entry.currency !== "USD")
		.map((entry) => formatCurrencyAmount(entry.amount, entry.currency));
	const totalUsd = pricedCount > 0 || usdReported !== undefined
		? (pricedCount > 0 ? cost : 0) + (usdReported ?? 0)
		: null;
	const costLabels = [
		...providers,
		...nonUsdReported,
		...(hasAntigravity && acpSummary.reportedCosts.length === 0 ? ["Antigravity"] : []),
		...(hasClaudeCode ? ["CLI"] : []),
	];
	const costLabel = planCostLabel(totalUsd, costLabels);
	const displayCacheHitRate =
		activeQuotaProvider === "openai-codex" && codexSummary.turnCount > 0
			? codexSummary.cacheHitRate
			: activeQuotaProvider === "antigravity" && acpSummary.acpTurnCount > 0
				? acpSummary.cacheHitRate
				: cacheHitRate;
	const cacheHitRateLabel =
		activeQuotaProvider === "openai-codex" && codexSummary.turnCount > 0 && codexSummary.turnCount < turns.length
			? "Codex cache hit rate"
			: activeQuotaProvider === "antigravity" && acpSummary.acpTurnCount > 0 && acpSummary.acpTurnCount < turns.length
				? "Antigravity cache hit rate"
				: "Cache hit rate";
	const antigravityReportedCount = turns.filter((turn) => isAntigravityTurn(turn) && hasValidReportedCost(turn.reportedCost)).length;
	const displayUnpriced = Math.max(0, unpriced - antigravityReportedCount);
	const hasReportedCacheRead = turns.some(
		(turn) => isAntigravityTurn(turn) && hasMeasuredTurnUsage(turn) && turn.steps.some((step) => typeof step.cacheReadTokens === "number"),
	);

	const [quotaState, setQuotaState] = useState<QuotaState | null>(null);
	const quotaRequestId = useRef(0);

	const loadQuota = useCallback(async (provider: ActiveQuotaProvider, refresh: boolean) => {
		const reqId = ++quotaRequestId.current;
		setQuotaState((prev) => ({
			provider,
			data: prev?.provider === provider ? prev.data : null,
			loading: true,
			error: null,
		} as QuotaState));
		try {
			const baseUrl = provider === "antigravity" ? "/api/antigravity/quota" : "/api/codex/quota";
			const url = refresh ? `${baseUrl}?refresh=1` : baseUrl;
			const init: RequestInit = provider === "antigravity"
				? { cache: "no-store", headers: { "x-learnharness-antigravity": "1" } }
				: { cache: "no-store" };
			const res = await fetch(url, init);
			const body = (await res.json().catch(() => null)) as unknown;
			if (quotaRequestId.current !== reqId) return;
			if (!res.ok) {
				const msg = (body && typeof body === "object" && "error" in body && typeof (body as { error?: unknown }).error === "string")
					? (body as { error: string }).error
					: `Limits request failed (${res.status})`;
				setQuotaState({ provider, data: null, loading: false, error: msg });
				return;
			}
			if (provider === "antigravity" && isAntigravityQuotaResponse(body)) {
				setQuotaState({ provider: "antigravity", data: body, loading: false, error: null });
			} else if (provider === "openai-codex" && isCodexQuotaResponse(body)) {
				setQuotaState({ provider: "openai-codex", data: body, loading: false, error: null });
			} else {
				setQuotaState({ provider, data: null, loading: false, error: "Invalid quota response." });
			}
		} catch (err) {
			if (quotaRequestId.current !== reqId) return;
			setQuotaState({
				provider,
				data: null,
				loading: false,
				error: err instanceof Error && err.message ? err.message : "Could not reach quota service.",
			});
		}
	}, []);

	useEffect(() => {
		quotaRequestId.current++;
		setQuotaState(null);
		if (!open || !canOpen || activeQuotaProvider === null) return;
		void loadQuota(activeQuotaProvider, false);
		return () => {
			quotaRequestId.current++;
		};
	}, [open, canOpen, activeQuotaProvider, loadQuota]);

	const scopedQuota = quotaState?.provider === activeQuotaProvider ? quotaState : null;

	return (
		<div
			data-testid="stats-bar"
			// pointer-events-auto: the sticky composer wrapper is pointer-events-none
			// (so its transparent gradient area never blocks scrolling) — this row
			// must re-enable events or every control on it is dead (the model-
			// control wave caught this live: buttons rendered, clicks never landed).
			className="pointer-events-auto relative flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-3 pt-2 text-xs text-muted-foreground sm:flex-nowrap"
		>
			{/* The summary button + its popover: the popover anchors to this
			    wrapper, CENTERED over the button itself (owner, stats round 2)
			    — not over the whole bar row, which made it line up oddly. The
			    outside-close ref anchors HERE too (owner, round 3): on the whole
			    bar it wrapped the model control, so clicking model/thinking never
			    counted as outside — the asymmetry the owner observed. */}
			{/* The leading slot (2026-10-04): the leftmost control surface —
			    the home composer's mode switch. */}
			{leadingSlot}
			{/* The left side: the session-data summary — only once a session
			    exists (turns). Pre-chat renders nothing (see the header). */}
			{canOpen && (
			<div ref={barRef} className="relative">
				{/* No tooltip — the numbers describe themselves and the popover
			    speaks on click (owner, subtlety round 2026-09-25). */}
			<button
				type="button"
				onClick={() => setOpen((o) => !o)}
				aria-expanded={open}
				data-testid="stats-summary"
				className="flex items-center gap-1.5 tabular-nums transition-colors hover:text-foreground"
			>
				<span data-testid="stats-context">
					{contextLabel}
				</span>
				<span aria-hidden>·</span>
				<span data-testid="stats-cost">{costLabel}</span>
			</button>
				{open && (
					<div
						ref={panelRef}
						data-testid="stats-detail"
						style={{ zIndex: INTERACTION_LAYER_Z_BASE + popupLayer.order }}
						className="absolute bottom-full left-0 mb-1.5 w-80 max-w-[calc(100vw-2rem)] translate-x-0 rounded-xl border bg-card p-3 text-xs shadow-xl sm:left-1/2 sm:-translate-x-1/2"
					>
						<div className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
							Session stats
						</div>
						<div className="flex flex-col gap-1 text-muted-foreground">
							<div className="flex justify-between gap-2">
								<span>Context (last call)</span>
								<span className="tabular-nums text-card-foreground">
									{contextLabel}
								</span>
							</div>
							{selectedModel?.startsWith(`${CLAUDE_CODE_PROVIDER}:`) && (
								<p>Window reported by Claude Code; may be lower for auto-compaction.</p>
							)}
							<div className="flex justify-between gap-2">
								<span>{subscription || ((hasAntigravity || codexSummary.turnCount > 0) && acpSummary.reportedCosts.length === 0 && pricedCount === 0) ? "Usage" : "Total cost"}</span>
								<span className="tabular-nums text-card-foreground">{costLabel}</span>
							</div>
							{displayCacheHitRate !== null && (
								<div data-testid="stats-cache-hit-rate" className="flex justify-between gap-2">
									<span>{cacheHitRateLabel}</span>
									<span className="tabular-nums text-card-foreground">{(displayCacheHitRate * 100).toFixed(1)}%</span>
								</div>
							)}
							{providers.includes("ChatGPT") && <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer" className="underline underline-offset-2">Manage ChatGPT usage</a>}
							{displayUnpriced > 0 && (
								<div className="flex justify-between gap-2">
									<span>Unpriced turns</span>
									<span className="tabular-nums text-card-foreground">{displayUnpriced}</span>
								</div>
							)}
						</div>
						{activeQuotaProvider === "antigravity" && hasAntigravity && (
							<div data-testid="antigravity-token-breakdown" className="mt-2.5 border-t pt-2">
								<div className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
									Antigravity tokens
								</div>
								{acpSummary.measuredTurnCount > 0 ? (
									<>
										<div className="flex flex-col gap-1 text-muted-foreground">
											<div className="flex justify-between gap-2">
												<span>Input</span>
												<span className="tabular-nums text-card-foreground">{formatTokens(acpSummary.inputTokens)}</span>
											</div>
											{(acpSummary.cacheReadTokens > 0 || hasReportedCacheRead) && (
												<div className="flex justify-between gap-2">
													<span>Cached</span>
													<span className="tabular-nums text-card-foreground">{formatTokens(acpSummary.cacheReadTokens)}</span>
												</div>
											)}
											{acpSummary.cacheWriteTokens > 0 && (
												<div className="flex justify-between gap-2">
													<span>Cache write</span>
													<span className="tabular-nums text-card-foreground">{formatTokens(acpSummary.cacheWriteTokens)}</span>
												</div>
											)}
											<div className="flex justify-between gap-2">
												<span>Output</span>
												<span className="tabular-nums text-card-foreground">
													{acpSummary.reasoningTokens > 0
														? `${formatTokens(acpSummary.outputTokens)} (incl. ${formatTokens(acpSummary.reasoningTokens)} reasoning)`
														: formatTokens(acpSummary.outputTokens)}
												</span>
											</div>
											<div className="flex justify-between gap-2">
												<span>Total</span>
												<span className="tabular-nums text-card-foreground">{formatTokens(acpSummary.totalTokens)}</span>
											</div>
										</div>
										{acpSummary.unmeasuredTurnCount > 0 && (
											<p data-testid="antigravity-usage-coverage" className="mt-1 text-[11px] text-muted-foreground/80">
												Reported across {acpSummary.measuredTurnCount} of {acpSummary.acpTurnCount} Antigravity turns
											</p>
										)}
									</>
								) : acpSummary.contextOnlyTurnCount > 0 ? (
									<p data-testid="antigravity-usage-pending" className="text-muted-foreground">
										Tokens finalize when prompt settles
									</p>
								) : (
									<p data-testid="antigravity-usage-unavailable" className="text-muted-foreground">
										Usage unavailable
									</p>
								)}
							</div>
						)}
						{activeQuotaProvider === "openai-codex" && codexSummary.turnCount > 0 && (
							<div data-testid="codex-tokens-section" className="mt-2.5 border-t pt-2">
								<div className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
									Codex tokens
								</div>
								{codexSummary.measuredTurnCount > 0 ? (
									<>
										<div className="flex flex-col gap-1 text-muted-foreground">
											<div className="flex justify-between gap-2">
												<span>Input</span>
												<span className="tabular-nums text-card-foreground">{formatTokens(codexSummary.inputTokens)}</span>
											</div>
											<div className="flex justify-between gap-2">
												<span>Cached</span>
												<span className="tabular-nums text-card-foreground">{formatTokens(codexSummary.cacheReadTokens)}</span>
											</div>
											{codexSummary.cacheWriteTokens > 0 && (
												<div className="flex justify-between gap-2">
													<span>Cache write</span>
													<span className="tabular-nums text-card-foreground">{formatTokens(codexSummary.cacheWriteTokens)}</span>
												</div>
											)}
											<div className="flex justify-between gap-2">
												<span>Output</span>
												<span className="tabular-nums text-card-foreground">
													{codexSummary.reasoningTokens > 0
														? `${formatTokens(codexSummary.outputTokens)} (incl. ${formatTokens(codexSummary.reasoningTokens)} reasoning)`
														: formatTokens(codexSummary.outputTokens)}
												</span>
											</div>
											<div className="flex justify-between gap-2">
												<span>Total</span>
												<span className="tabular-nums text-card-foreground">{formatTokens(codexSummary.totalTokens)}</span>
											</div>
										</div>
										{codexSummary.measuredTurnCount < codexSummary.turnCount && (
											<p data-testid="codex-usage-coverage" className="mt-1 text-[11px] text-muted-foreground/80">
												Reported across {codexSummary.measuredTurnCount} of {codexSummary.turnCount} Codex turns
											</p>
										)}
									</>
								) : (
									<p data-testid="codex-usage-unavailable" className="text-muted-foreground">
										Usage unavailable
									</p>
								)}
							</div>
						)}
						{activeQuotaProvider === "antigravity" && (
							<QuotaLimitsSection
								prefix="antigravity"
								loading={scopedQuota?.loading ?? false}
								error={scopedQuota?.error ?? (scopedQuota?.provider === "antigravity" ? scopedQuota.data?.error ?? null : null)}
								available={scopedQuota?.provider === "antigravity" ? (scopedQuota.data?.available ?? false) : false}
								stale={scopedQuota?.provider === "antigravity" ? (scopedQuota.data?.stale ?? false) : false}
								accountLabel={scopedQuota?.provider === "antigravity" ? scopedQuota.data?.accountLabel : null}
								windows={scopedQuota?.provider === "antigravity" ? (scopedQuota.data?.windows ?? []) : []}
								hasPayload={scopedQuota?.provider === "antigravity" && scopedQuota.data !== null}
								onRefresh={() => void loadQuota("antigravity", true)}
							/>
						)}
						{activeQuotaProvider === "openai-codex" && (
							<QuotaLimitsSection
								prefix="codex"
								subtitle={`OpenAI Codex${scopedQuota?.provider === "openai-codex" && scopedQuota.data?.planType ? ` · ${scopedQuota.data.planType}` : ""}`}
								sourceBadge={scopedQuota?.provider === "openai-codex" && scopedQuota.data?.source === "response-headers" ? "from last turn" : undefined}
								loading={scopedQuota?.loading ?? false}
								error={scopedQuota?.error ?? (scopedQuota?.provider === "openai-codex" ? scopedQuota.data?.error ?? null : null)}
								available={scopedQuota?.provider === "openai-codex" ? (scopedQuota.data?.available ?? false) : false}
								stale={scopedQuota?.provider === "openai-codex" ? (scopedQuota.data?.stale ?? false) : false}
								accountLabel={scopedQuota?.provider === "openai-codex" ? scopedQuota.data?.accountLabel : null}
								windows={scopedQuota?.provider === "openai-codex"
									? (scopedQuota.data?.windows ?? []).map((w) => ({
										id: w.id,
										label: w.label,
										remainingPercent: w.remainingFraction * 100,
										resetsAt: w.resetAt ?? undefined,
									}))
									: []}
								hasPayload={scopedQuota?.provider === "openai-codex" && scopedQuota.data !== null}
								onRefresh={() => void loadQuota("openai-codex", true)}
							/>
						)}
						{turns.length > 0 && (
							<>
								<div className="mb-1 mt-2.5 border-t pt-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
									Turns
								</div>
								<ul className="flex max-h-56 flex-col gap-1 overflow-y-auto">
									{turns.map((turn, i) => {
										const c = pricing?.turnCosts[turn.id] ?? null;
										let turnLabel: string;
										if (turn.model.startsWith(`${CLAUDE_CODE_PROVIDER}:`)) {
											turnLabel = "CLI";
										} else if (isAntigravityTurn(turn)) {
											if (hasValidReportedCost(turn.reportedCost)) {
												turnLabel = formatCurrencyAmount(turn.reportedCost.amount, turn.reportedCost.currency);
											} else if (hasMeasuredTurnUsage(turn)) {
												const turnSummary = summarizeAcpSessionUsage([turn]);
												turnLabel = `${formatTokens(turnSummary.totalTokens)} tok`;
											} else if (turn.acpContext !== undefined) {
												turnLabel = `${formatTokens(turn.acpContext.used)} ctx`;
											} else {
												turnLabel = "—";
											}
										} else if (isCodexTurn(turn)) {
											const summary = codexTurnSummary(turn);
											turnLabel = summary.hasMeasuredUsage && summary.totalTokens > 0
												? `${formatTokens(summary.totalTokens)} tok`
												: "—";
										} else {
											turnLabel = subscriptionLabel(turn.model) ?? (c === null ? "—" : formatUsd(c));
										}
										return (
											<li key={`${turn.messageId}-${i}`} className="flex items-center justify-between gap-2">
												<span className="truncate text-muted-foreground">
													#{i + 1} · {prettyModel(turn.model, true)}
												</span>
												<span className="flex shrink-0 items-center gap-2 tabular-nums text-card-foreground">
													<span className="text-muted-foreground">{turn.steps.length} steps</span>
													<span>{turnLabel}</span>
												</span>
											</li>
										);
									})}
								</ul>
							</>
						)}
					</div>
				)}
			</div>
			)}
			{/* The middle slot: dictation (owner, 2026-09-17). flex-1 lets the
			    meter expand into the row's free width; justify-center keeps the
			    lone idle mic button visually centered. */}
			{dictationSlot && (
				<div className="flex min-w-0 flex-1 items-center justify-center">{dictationSlot}</div>
			)}
			{/* The model + thinking control — one controller for the conversation
			    agents (prober/teacher); the record's `turns` above still folds
			    the ACTUAL models billed, regardless of what the picker says. */}
			<ModelControl chatId={chatId} onModelChange={modelChanged} />
		</div>
	);
}
