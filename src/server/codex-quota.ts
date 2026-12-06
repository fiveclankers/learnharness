import type { Api, Model, ModelAuth } from "@earendil-works/pi-ai";
import {
	getLatestCodexRateLimitSnapshot,
	type CodexRateLimitSnapshot,
} from "../agent/codex-rate-limit.ts";
import {
	nativeSubscriptionConnected,
	nativeSubscriptionModels,
	nativeSubscriptionStatus,
	subscriptionLease,
	subscriptionScope,
} from "../agent/subscription-bridge.ts";
import {
	extractChatGptAccountId,
	parseCodexWhamUsage,
	type CodexQuotaResponse,
} from "../core/contracts/codex-quota.ts";
import type { NativeSubscriptionScope, NativeSubscriptionStatus } from "../core/contracts/subscriptions.ts";

export const DEFAULT_CODEX_QUOTA_CACHE_TTL_MS = 120_000;
export const DEFAULT_CODEX_HEADER_FRESH_MS = 60_000;
export const DEFAULT_CODEX_USAGE_TIMEOUT_MS = 8_000;
export const DEFAULT_CODEX_WHAM_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
export const FALLBACK_CODEX_MODEL_ID = "gpt-6.2-sol";

export interface CodexQuotaServiceDeps {
	cacheTtlMs?: number;
	headerFreshMs?: number;
	requestTimeoutMs?: number;
	usageUrl?: string;
	now?: () => number;
	fetchImpl?: typeof fetch;
	isConnected?: () => boolean;
	getStatus?: () => NativeSubscriptionStatus | undefined;
	getModels?: () => Model<Api>[];
	getScope?: (modelId: string) => NativeSubscriptionScope;
	getLease?: (scope: NativeSubscriptionScope, background: boolean) => Promise<ModelAuth>;
	getHeaderSnapshot?: (connectionId?: string) => CodexRateLimitSnapshot | null;
}

export interface CodexQuotaService {
	getQuota(options?: { refresh?: boolean }): Promise<CodexQuotaResponse>;
}

function cloneQuotaResponse(
	response: CodexQuotaResponse,
	overrides: Partial<CodexQuotaResponse> = {},
): CodexQuotaResponse {
	return {
		...response,
		windows: response.windows.map((w) => ({ ...w })),
		...overrides,
	};
}

function sanitizeError(err: unknown, fallback = "Unable to read Codex usage limits"): string {
	const raw = err instanceof Error ? err.message : typeof err === "string" ? err : fallback;
	const redacted = raw
		.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]")
		.replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[redacted]");
	const normalized = redacted.replace(/\s+/g, " ").trim();
	if (!normalized) return fallback;
	return normalized.length > 200 ? `${normalized.slice(0, 197)}...` : normalized;
}

function disconnectedResponse(nowMs: number): CodexQuotaResponse {
	return {
		available: false,
		source: "none",
		accountLabel: null,
		planType: null,
		windows: [],
		fetchedAt: nowMs,
		stale: false,
		error: "OpenAI Codex is not connected.",
	};
}

function unavailableResponse(nowMs: number, error = "Run a Codex turn or retry Refresh to load usage limits."): CodexQuotaResponse {
	return {
		available: false,
		source: "none",
		accountLabel: null,
		planType: null,
		windows: [],
		fetchedAt: nowMs,
		stale: false,
		error,
	};
}

/**
 * Create an injectable OpenAI Codex quota service with 120s TTL caching,
 * passive response-header fast path, singleflight deduplication, and
 * connection-scoped cache invalidation.
 */
export function createCodexQuotaService(deps: CodexQuotaServiceDeps = {}): CodexQuotaService {
	const cacheTtlMs = deps.cacheTtlMs ?? DEFAULT_CODEX_QUOTA_CACHE_TTL_MS;
	const headerFreshMs = deps.headerFreshMs ?? DEFAULT_CODEX_HEADER_FRESH_MS;
	const requestTimeoutMs = deps.requestTimeoutMs ?? DEFAULT_CODEX_USAGE_TIMEOUT_MS;
	const usageUrl = deps.usageUrl ?? DEFAULT_CODEX_WHAM_USAGE_URL;
	const now = deps.now ?? (() => Date.now());
	const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
	const isConnected = deps.isConnected ?? (() => nativeSubscriptionConnected("openai-codex"));
	const getStatus = deps.getStatus ?? (() => nativeSubscriptionStatus("openai-codex"));
	const getModels = deps.getModels ?? nativeSubscriptionModels;
	const getScope = deps.getScope ?? ((modelId: string) => subscriptionScope("openai-codex", modelId));
	const getLease = deps.getLease ?? subscriptionLease;
	const getHeaderSnapshot = deps.getHeaderSnapshot ?? getLatestCodexRateLimitSnapshot;

	let cached: CodexQuotaResponse | null = null;
	let cachedConnectionId: string | null = null;
	let inFlightRead: { connectionId: string; promise: Promise<CodexQuotaResponse> } | null = null;
	let inFlightRefresh: { connectionId: string; promise: Promise<CodexQuotaResponse> } | null = null;

	function invalidateIfConnectionChanged(connectionId: string | null): void {
		if (cached && cachedConnectionId !== connectionId) {
			cached = null;
			cachedConnectionId = null;
		}
	}

	function resolveModelId(): string {
		const codexModel = getModels().find((m) => m.provider === "openai-codex-subscription");
		return codexModel?.id ?? FALLBACK_CODEX_MODEL_ID;
	}

	function headerSnapshotResponse(
		snapshot: CodexRateLimitSnapshot,
		connectionId: string,
		stale: boolean,
		error: string | null,
	): CodexQuotaResponse {
		return {
			available: true,
			source: "response-headers",
			accountLabel: cachedConnectionId === connectionId ? (cached?.accountLabel ?? null) : null,
			planType: snapshot.planType,
			windows: snapshot.windows.map((w) => ({ ...w })),
			fetchedAt: snapshot.capturedAt,
			stale,
			error,
		};
	}

	async function executeActivePoll(scope: NativeSubscriptionScope, refresh: boolean): Promise<CodexQuotaResponse> {
		try {
			const auth = await getLease(scope, false);
			if (typeof fetchImpl !== "function") {
				throw new Error("Fetch is unavailable");
			}
			const accountId = extractChatGptAccountId(auth.apiKey);
			const headers: Record<string, string> = {
				Authorization: `Bearer ${auth.apiKey ?? ""}`,
				Accept: "application/json",
				...(accountId ? { "chatgpt-account-id": accountId } : {}),
				...(auth.headers ?? {}),
			};
			const response = await fetchImpl(usageUrl, {
				method: "GET",
				headers,
				signal: AbortSignal.timeout(requestTimeoutMs),
			});
			if (!response.ok) {
				throw new Error(`Codex usage check failed (HTTP ${response.status})`);
			}
			const raw: unknown = await response.json();
			const fetchedAt = now();
			const parsed = parseCodexWhamUsage(raw, fetchedAt);
			if (!parsed) {
				throw new Error("Codex usage response did not contain quota windows");
			}

			const result: CodexQuotaResponse = {
				available: true,
				source: "wham-usage",
				accountLabel: parsed.accountLabel,
				planType: parsed.planType,
				windows: parsed.windows,
				fetchedAt,
				stale: false,
				error: null,
			};

			let stillSameConnection = isConnected();
			if (stillSameConnection) {
				try {
					stillSameConnection = getScope(scope.selectedModelId).connectionId === scope.connectionId;
				} catch {
					stillSameConnection = false;
				}
			}
			if (stillSameConnection) {
				cached = cloneQuotaResponse(result);
				cachedConnectionId = scope.connectionId;
			}

			return cloneQuotaResponse(result);
		} catch (err) {
			const latestHeaders = getHeaderSnapshot(scope.connectionId);
			if (latestHeaders && latestHeaders.connectionId === scope.connectionId) {
				return headerSnapshotResponse(
					latestHeaders,
					scope.connectionId,
					refresh,
					refresh ? sanitizeError(err) : null,
				);
			}

			if (cached && cachedConnectionId === scope.connectionId) {
				return cloneQuotaResponse(cached, {
					stale: true,
					error: sanitizeError(err),
				});
			}

			return unavailableResponse(now());
		}
	}

	async function getQuota(options: { refresh?: boolean } = {}): Promise<CodexQuotaResponse> {
		const refresh = options.refresh === true;

		if (!isConnected()) {
			cached = null;
			cachedConnectionId = null;
			return disconnectedResponse(now());
		}

		const modelId = resolveModelId();
		let scope: NativeSubscriptionScope;
		try {
			scope = getScope(modelId);
		} catch {
			const statusConnId = getStatus()?.connectionId ?? null;
			invalidateIfConnectionChanged(statusConnId);
			if (statusConnId) {
				const headerSnap = getHeaderSnapshot(statusConnId);
				if (headerSnap && headerSnap.connectionId === statusConnId) {
					return headerSnapshotResponse(headerSnap, statusConnId, refresh, null);
				}
				if (cached && cachedConnectionId === statusConnId) {
					return cloneQuotaResponse(cached, {
						stale: true,
						error: "Run a Codex turn or retry Refresh to load usage limits.",
					});
				}
			}
			return unavailableResponse(now());
		}

		const connectionId = scope.connectionId;
		invalidateIfConnectionChanged(connectionId);

		const headerSnapshot = getHeaderSnapshot(connectionId);
		const validHeaders =
			headerSnapshot && headerSnapshot.connectionId === connectionId ? headerSnapshot : null;

		if (!refresh) {
			const currentNow = now();
			const cacheFresh =
				cached !== null &&
				cachedConnectionId === connectionId &&
				currentNow - cached.fetchedAt < cacheTtlMs;
			const cacheAtLeastAsNewAsHeaders =
				!validHeaders || (cached !== null && cached.fetchedAt >= validHeaders.capturedAt);

			if (cacheFresh && cacheAtLeastAsNewAsHeaders && cached) {
				return cloneQuotaResponse(cached, { stale: false, error: null });
			}

			const headersNewerThanCache = !cached || (validHeaders !== null && validHeaders.capturedAt > cached.fetchedAt);
			if (validHeaders && headersNewerThanCache && currentNow - validHeaders.capturedAt < headerFreshMs) {
				return headerSnapshotResponse(validHeaders, connectionId, false, null);
			}
		}

		if (refresh) {
			if (inFlightRefresh && inFlightRefresh.connectionId === connectionId) {
				return inFlightRefresh.promise;
			}
			const promise = executeActivePoll(scope, true).finally(() => {
				if (inFlightRefresh?.promise === promise) {
					inFlightRefresh = null;
				}
			});
			inFlightRefresh = { connectionId, promise };
			return promise;
		}

		if (inFlightRefresh && inFlightRefresh.connectionId === connectionId) {
			return inFlightRefresh.promise;
		}
		if (inFlightRead && inFlightRead.connectionId === connectionId) {
			return inFlightRead.promise;
		}

		const promise = executeActivePoll(scope, false).finally(() => {
			if (inFlightRead?.promise === promise) {
				inFlightRead = null;
			}
		});
		inFlightRead = { connectionId, promise };
		return promise;
	}

	return { getQuota };
}

const SINGLETON_KEY = Symbol.for("lh.codex.quotaService");
const injectedServices = new WeakMap<CodexQuotaServiceDeps, CodexQuotaService>();

function getSingletonService(): CodexQuotaService {
	const g = globalThis as typeof globalThis & { [SINGLETON_KEY]?: CodexQuotaService };
	if (!g[SINGLETON_KEY]) {
		g[SINGLETON_KEY] = createCodexQuotaService();
	}
	return g[SINGLETON_KEY];
}

/**
 * Fetch OpenAI Codex subscription quota via the singleton service (or an
 * isolated service bound to `deps` when injected for tests). Never throws.
 */
export async function getCodexQuota(
	opts?: { refresh?: boolean },
	deps?: CodexQuotaServiceDeps,
): Promise<CodexQuotaResponse> {
	try {
		if (deps) {
			let service = injectedServices.get(deps);
			if (!service) {
				service = createCodexQuotaService(deps);
				injectedServices.set(deps, service);
			}
			return await service.getQuota(opts);
		}
		return await getSingletonService().getQuota(opts);
	} catch (err) {
		return unavailableResponse(deps?.now?.() ?? Date.now(), sanitizeError(err));
	}
}
