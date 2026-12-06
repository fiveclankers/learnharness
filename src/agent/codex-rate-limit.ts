import {
	parseCodexRateLimitHeaders,
	type CodexQuotaWindow,
} from "../core/contracts/codex-quota.ts";

export interface CodexRateLimitSnapshot {
	connectionId: string;
	capturedAt: number;
	planType: string | null;
	windows: CodexQuotaWindow[];
}

interface CodexRateLimitStore {
	latestConnectionId: string | null;
	byConnection: Map<string, CodexRateLimitSnapshot>;
}

const KEY = Symbol.for("lh.codex.rateLimitSnapshot");

function getStore(): CodexRateLimitStore {
	const g = globalThis as typeof globalThis & { [KEY]?: CodexRateLimitStore };
	if (!g[KEY]) {
		g[KEY] = {
			latestConnectionId: null,
			byConnection: new Map(),
		};
	}
	return g[KEY];
}

function cloneSnapshot(snapshot: CodexRateLimitSnapshot): CodexRateLimitSnapshot {
	return {
		connectionId: snapshot.connectionId,
		capturedAt: snapshot.capturedAt,
		planType: snapshot.planType,
		windows: snapshot.windows.map((w) => ({ ...w })),
	};
}

/**
 * Passively capture `x-codex-*` rate-limit headers from an OpenAI Codex HTTP
 * response. Never stores credentials or throws.
 */
export function recordCodexRateLimitHeaders(
	connectionId: string,
	headers: Headers | Record<string, string | undefined>,
	nowMs: number = Date.now(),
): void {
	try {
		if (typeof connectionId !== "string" || connectionId.trim().length === 0) return;
		const parsed = parseCodexRateLimitHeaders(headers, nowMs);
		if (!parsed) return;

		const store = getStore();
		store.byConnection.set(connectionId, {
			connectionId,
			capturedAt: nowMs,
			planType: parsed.planType,
			windows: parsed.windows.map((w) => ({ ...w })),
		});
		store.latestConnectionId = connectionId;
	} catch {
		// Passive capture must never disrupt request/response flow.
	}
}

export function getLatestCodexRateLimitSnapshot(connectionId?: string): CodexRateLimitSnapshot | null {
	const store = getStore();
	const targetId = connectionId !== undefined ? connectionId : store.latestConnectionId;
	if (!targetId) return null;
	const entry = store.byConnection.get(targetId);
	return entry ? cloneSnapshot(entry) : null;
}

export function clearCodexRateLimitSnapshot(): void {
	const store = getStore();
	store.byConnection.clear();
	store.latestConnectionId = null;
}
