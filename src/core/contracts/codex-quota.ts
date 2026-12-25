export type CodexQuotaSource = "wham-usage" | "response-headers" | "none";

export interface CodexQuotaWindow {
	id: string;
	label: string;
	remainingFraction: number;
	usedPercent: number;
	resetAt: string | null;
	windowMinutes: number | null;
}

export interface CodexQuotaResponse {
	available: boolean;
	source: CodexQuotaSource;
	accountLabel: string | null;
	planType: string | null;
	windows: CodexQuotaWindow[];
	fetchedAt: number;
	stale: boolean;
	error: string | null;
}

export interface ParsedCodexRateLimitHeaders {
	planType: string | null;
	windows: CodexQuotaWindow[];
}

export interface ParsedCodexWhamUsage {
	planType: string | null;
	accountLabel: string | null;
	windows: CodexQuotaWindow[];
}

const EPOCH_SENTINEL = "1970-01-01T00:00:00Z";

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isCodexQuotaWindow(value: unknown): value is CodexQuotaWindow {
	if (!isRecord(value)) return false;
	return (
		typeof value.id === "string" &&
		typeof value.label === "string" &&
		typeof value.remainingFraction === "number" &&
		Number.isFinite(value.remainingFraction) &&
		typeof value.usedPercent === "number" &&
		Number.isFinite(value.usedPercent) &&
		(value.resetAt === null || typeof value.resetAt === "string") &&
		(value.windowMinutes === null || (typeof value.windowMinutes === "number" && Number.isFinite(value.windowMinutes)))
	);
}

export function isCodexQuotaResponse(value: unknown): value is CodexQuotaResponse {
	if (!isRecord(value)) return false;
	return (
		typeof value.available === "boolean" &&
		(value.source === "wham-usage" || value.source === "response-headers" || value.source === "none") &&
		(value.accountLabel === null || typeof value.accountLabel === "string") &&
		(value.planType === null || typeof value.planType === "string") &&
		Array.isArray(value.windows) &&
		value.windows.every(isCodexQuotaWindow) &&
		typeof value.fetchedAt === "number" &&
		Number.isFinite(value.fetchedAt) &&
		typeof value.stale === "boolean" &&
		(value.error === null || typeof value.error === "string")
	);
}

function decodeBase64UrlUtf8(segment: string): string | null {
	try {
		const normalized = segment.replace(/-/g, "+").replace(/_/g, "/");
		const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
		const binary = atob(padded);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) {
			bytes[i] = binary.charCodeAt(i);
		}
		return new TextDecoder().decode(bytes);
	} catch {
		return null;
	}
}

/**
 * Safely extract `chatgpt_account_id` from a JWT payload without verifying
 * signatures, throwing, or logging sensitive token material.
 */
export function extractChatGptAccountId(jwt: string | undefined): string | null {
	if (typeof jwt !== "string") return null;
	const trimmed = jwt.trim();
	if (!trimmed) return null;
	const parts = trimmed.split(".");
	if (parts.length < 2 || parts.length > 3) return null;
	const payloadSegment = parts[1];
	if (!payloadSegment) return null;

	const decoded = decodeBase64UrlUtf8(payloadSegment);
	if (!decoded) return null;

	try {
		const payload: unknown = JSON.parse(decoded);
		if (!isRecord(payload)) return null;

		const authClaim = payload["https://api.openai.com/auth"];
		const nestedAccountId = isRecord(authClaim) ? authClaim.chatgpt_account_id : undefined;
		const candidate = typeof nestedAccountId === "string" ? nestedAccountId : payload.chatgpt_account_id;
		if (typeof candidate !== "string") return null;
		const accountId = candidate.trim();
		return accountId.length > 0 ? accountId : null;
	} catch {
		return null;
	}
}

function formatPlanType(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;
	return trimmed
		.split(/[\s_-]+/)
		.filter(Boolean)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
		.join(" ");
}

function parseFiniteNumber(raw: unknown): number | null {
	if (typeof raw === "number") {
		return Number.isFinite(raw) ? raw : null;
	}
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (!trimmed) return null;
		const num = Number(trimmed);
		return Number.isFinite(num) ? num : null;
	}
	return null;
}

function formatWindowLabel(id: string, windowMinutes: number | null, customPrefix?: string): string {
	let durationLabel: string;
	if (windowMinutes !== null && windowMinutes > 0) {
		if (windowMinutes === 10080) {
			durationLabel = "Weekly limit";
		} else if (windowMinutes >= 1440) {
			durationLabel = `${Math.round(windowMinutes / 1440)}d limit`;
		} else if (windowMinutes >= 60) {
			durationLabel = `${Math.round(windowMinutes / 60)}h limit`;
		} else {
			durationLabel = `${Math.round(windowMinutes)}m limit`;
		}
	} else if (id === "primary") {
		durationLabel = "5h limit";
	} else if (id === "secondary") {
		durationLabel = "Weekly limit";
	} else {
		durationLabel = "Usage limit";
	}

	return customPrefix ? `${customPrefix} (${durationLabel.replace(/ limit$/, "")})` : durationLabel;
}

function parseResetTimestamp(rawResetAt: unknown, rawResetAfterSeconds: unknown, nowMs: number): string | null {
	if (typeof rawResetAt === "number" && Number.isFinite(rawResetAt) && rawResetAt > 0) {
		const ms = rawResetAt > 1e12 ? rawResetAt : rawResetAt * 1000;
		return new Date(ms).toISOString();
	}

	if (typeof rawResetAt === "string") {
		const trimmed = rawResetAt.trim();
		if (trimmed && trimmed !== EPOCH_SENTINEL) {
			const numeric = Number(trimmed);
			if (Number.isFinite(numeric) && numeric > 0) {
				const ms = numeric > 1e12 ? numeric : numeric * 1000;
				return new Date(ms).toISOString();
			}
			const parsedMs = Date.parse(trimmed);
			if (Number.isFinite(parsedMs) && parsedMs > 0) {
				return new Date(parsedMs).toISOString();
			}
		}
	}

	const resetAfter = parseFiniteNumber(rawResetAfterSeconds);
	if (resetAfter !== null && resetAfter >= 0) {
		return new Date(nowMs + resetAfter * 1000).toISOString();
	}

	return null;
}

function buildWindow(opts: {
	id: string;
	usedPercentRaw: unknown;
	windowMinutesRaw: unknown;
	resetAtRaw: unknown;
	resetAfterSecondsRaw: unknown;
	nowMs: number;
	customPrefix?: string;
}): CodexQuotaWindow | null {
	const parsedUsed = parseFiniteNumber(opts.usedPercentRaw);
	if (parsedUsed === null) return null;

	const usedPercent = Math.min(100, Math.max(0, parsedUsed));
	const remainingFraction = Math.max(0, Math.min(1, (100 - usedPercent) / 100));

	const parsedMinutes = parseFiniteNumber(opts.windowMinutesRaw);
	const windowMinutes = parsedMinutes !== null && parsedMinutes > 0 ? Math.round(parsedMinutes) : null;

	return {
		id: opts.id,
		label: opts.customPrefix && windowMinutes === null ? opts.customPrefix : formatWindowLabel(opts.id, windowMinutes, opts.customPrefix),
		remainingFraction,
		usedPercent,
		resetAt: parseResetTimestamp(opts.resetAtRaw, opts.resetAfterSecondsRaw, opts.nowMs),
		windowMinutes,
	};
}

function normalizeHeaderLookup(headers: Headers | Record<string, string | undefined>): (name: string) => string | undefined {
	if (typeof (headers as Headers).get === "function") {
		const headerObj = headers as Headers;
		return (name: string) => headerObj.get(name) ?? undefined;
	}
	const map = new Map<string, string>();
	for (const [key, value] of Object.entries(headers)) {
		if (typeof value === "string") {
			map.set(key.toLowerCase(), value);
		}
	}
	return (name: string) => map.get(name.toLowerCase());
}

/**
 * Case-insensitively parse `x-codex-*` rate-limit response headers into
 * normalized quota windows. Returns `null` if no valid window is present.
 */
export function parseCodexRateLimitHeaders(
	headers: Headers | Record<string, string | undefined>,
	nowMs: number = Date.now(),
): ParsedCodexRateLimitHeaders | null {
	if (!headers || typeof headers !== "object") return null;
	const getHeader = normalizeHeaderLookup(headers);

	const windows: CodexQuotaWindow[] = [];
	for (const slot of ["primary", "secondary"] as const) {
		const window = buildWindow({
			id: slot,
			usedPercentRaw: getHeader(`x-codex-${slot}-used-percent`),
			windowMinutesRaw: getHeader(`x-codex-${slot}-window-minutes`),
			resetAtRaw: getHeader(`x-codex-${slot}-reset-at`),
			resetAfterSecondsRaw: getHeader(`x-codex-${slot}-reset-after-seconds`),
			nowMs,
		});
		if (window) windows.push(window);
	}

	if (windows.length === 0) return null;

	return {
		planType: formatPlanType(getHeader("x-codex-plan-type")),
		windows,
	};
}

function parseWhamWindowObject(
	id: string,
	rawWindow: unknown,
	nowMs: number,
	customPrefix?: string,
): CodexQuotaWindow | null {
	if (!isRecord(rawWindow)) return null;
	const limitSeconds = parseFiniteNumber(rawWindow.limit_window_seconds);
	const windowMinutes = limitSeconds !== null && limitSeconds > 0 ? Math.max(1, Math.round(limitSeconds / 60)) : null;

	return buildWindow({
		id,
		usedPercentRaw: rawWindow.used_percent,
		windowMinutesRaw: windowMinutes,
		resetAtRaw: rawWindow.reset_at,
		resetAfterSecondsRaw: rawWindow.reset_after_seconds,
		nowMs,
		customPrefix,
	});
}

function parseWhamRateLimitGroup(
	rateLimit: unknown,
	ids: { primary: string; secondary: string },
	nowMs: number,
	customPrefix?: string,
): CodexQuotaWindow[] {
	if (!isRecord(rateLimit)) return [];
	const windows: CodexQuotaWindow[] = [];
	const primary = parseWhamWindowObject(ids.primary, rateLimit.primary_window, nowMs, customPrefix);
	if (primary) windows.push(primary);
	const secondary = parseWhamWindowObject(ids.secondary, rateLimit.secondary_window, nowMs, customPrefix);
	if (secondary) windows.push(secondary);
	return windows;
}

/**
 * Parse `GET https://chatgpt.com/backend-api/wham/usage` JSON into normalized
 * quota windows. Returns `null` if no valid window is present.
 */
export function parseCodexWhamUsage(raw: unknown, nowMs: number = Date.now()): ParsedCodexWhamUsage | null {
	if (!isRecord(raw)) return null;

	const windows: CodexQuotaWindow[] = [];
	windows.push(
		...parseWhamRateLimitGroup(raw.rate_limit, { primary: "primary", secondary: "secondary" }, nowMs),
	);

	if (isRecord(raw.code_review_rate_limit)) {
		const groupWindows = parseWhamRateLimitGroup(
			raw.code_review_rate_limit,
			{ primary: "code-review", secondary: "code-review-secondary" },
			nowMs,
			"Code review",
		);
		if (groupWindows.length > 0) {
			windows.push(...groupWindows);
		} else {
			const direct = parseWhamWindowObject("code-review", raw.code_review_rate_limit, nowMs, "Code review");
			if (direct) windows.push(direct);
		}
	}

	if (Array.isArray(raw.additional_rate_limits)) {
		const seenIds = new Set(windows.map((w) => w.id));
		raw.additional_rate_limits.forEach((entry, index) => {
			if (!isRecord(entry)) return;
			const rawLabel =
				(typeof entry.limit_name === "string" && entry.limit_name.trim()) ||
				(typeof entry.metered_feature === "string" && entry.metered_feature.trim()) ||
				`Additional ${index + 1}`;
			const slug =
				(typeof entry.metered_feature === "string" && entry.metered_feature.trim()) ||
				rawLabel
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, "-")
					.replace(/^-+|-+$/g, "") ||
				`additional-${index + 1}`;
			const baseId = seenIds.has(slug) ? `${slug}-${index + 1}` : slug;
			const extraWindows = parseWhamRateLimitGroup(
				entry.rate_limit,
				{ primary: baseId, secondary: `${baseId}-secondary` },
				nowMs,
				rawLabel,
			);
			for (const w of extraWindows) {
				seenIds.add(w.id);
				windows.push(w);
			}
		});
	}

	if (windows.length === 0) return null;

	const rawEmail = typeof raw.email === "string" ? raw.email.trim() : "";
	return {
		planType: formatPlanType(raw.plan_type),
		accountLabel: rawEmail.length > 0 ? rawEmail : null,
		windows,
	};
}
