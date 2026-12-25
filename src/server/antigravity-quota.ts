import { spawn } from "node:child_process";
import { getAntigravityBinary } from "../agent/antigravity/binary.ts";
import { externalCliEnv } from "../core/auth-env.ts";
import type {
	AntigravityQuotaResponse,
	AntigravityQuotaWindow,
	AntigravityQuotaWindowKind,
} from "../core/contracts/antigravity.ts";

export interface ResolvedAntigravityBinary {
	path: string;
	kind?: string;
}

const REMOVED_ANTIGRAVITY_ENV_KEYS = [
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"GOOGLE_APPLICATION_CREDENTIALS",
	"GOOGLE_CLOUD_PROJECT",
	"GOOGLE_CLOUD_PROJECT_ID",
	"GOOGLE_CLOUD_LOCATION",
	"GOOGLE_CLOUD_QUOTA_PROJECT",
	"GOOGLE_GENAI_USE_VERTEXAI",
	"GCLOUD_PROJECT",
	"CLOUDSDK_CORE_PROJECT",
	"VERTEXAI_PROJECT",
	"VERTEXAI_LOCATION",
	"AGY_ACP_CCPA_PROJECT",
	"AGY_ACP_ENABLE_OAUTH",
	"GEMINI_HOME",
	"GEMINI_CLI_HOME",
	"GEMINI_SYSTEM_MD",
	"GEMINI_WRITE_SYSTEM_MD",
	"AGY_ACP_FORCE_FILE_STORAGE",
	"ANTIGRAVITY_HARNESS_PATH",
	"ANTIGRAVITY_OAUTH_TOKEN",
	"ANTIGRAVITY_API_KEY",
	"ANTIGRAVITY_CLI_ALIAS",
	"NODE_OPTIONS",
	"NODE_DEBUG",
	"NODE_EXTRA_CA_CERTS",
	"ELECTRON_RUN_AS_NODE",
	"CHROME_CRASHPAD_PIPE_NAME",
	"PYTHONUNBUFFERED",
	"SSH_CONNECTION",
	"SSH_CLIENT",
	"SSH_TTY",
] as const;

export const DEFAULT_BRIDGE_QUOTAS_URL = "http://127.0.0.1:47821/quotas";
export const PRIMARY_ANTIGRAVITY_ACCOUNT_ID = "antigravity";
export const PRIMARY_ANTIGRAVITY_ACCOUNT_LABEL = "Antigravity";
export const DEFAULT_QUOTA_CACHE_TTL_MS = 300_000;
export const DEFAULT_BRIDGE_TIMEOUT_MS = 1_500;
export const DEFAULT_CLI_TIMEOUT_MS = 20_000;
export const DEFAULT_CLI_MAX_OUTPUT_BYTES = 256 * 1024;

const VALID_WINDOW_KINDS = new Set<AntigravityQuotaWindowKind>(["session", "weekly", "monthly", "other"]);
const SCRUBBED_QUOTA_ENV_PATTERN = /^(ANTIGRAVITY_.*|AGY_.*|GEMINI_HOME|T3_.*|T3CODE_.*|SSH_.*)$/i;
const AUTH_REQUIRED_PATTERN = /Authentication required/i;
const EPOCH_SENTINEL = "1970-01-01T00:00:00Z";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export interface ParsedBridgePrimaryQuota {
	accountId: string;
	accountLabel: string;
	windows: AntigravityQuotaWindow[];
}

export interface AntigravityQuotaCliRunnerOptions {
	timeoutMs: number;
	maxOutputBytes: number;
	env: NodeJS.ProcessEnv;
}

export interface AntigravityQuotaServiceDeps {
	bridgeUrl?: string;
	bridgeTimeoutMs?: number;
	cliTimeoutMs?: number;
	cacheTtlMs?: number;
	maxOutputBytes?: number;
	now?: () => number;
	fetchImpl?: typeof fetch;
	resolveBinary?: () => Promise<ResolvedAntigravityBinary | null>;
	runCli?: (binaryPath: string, options: AntigravityQuotaCliRunnerOptions) => Promise<string>;
	baseEnv?: () => NodeJS.ProcessEnv;
}

export interface AntigravityQuotaService {
	getQuota(options?: { refresh?: boolean }): Promise<AntigravityQuotaResponse>;
}

function roundTenth(value: number): number {
	return Math.round(value * 10) / 10;
}

function parseFutureResetIso(rawReset: unknown, nowMs: number): string | undefined {
	if (typeof rawReset !== "string") return undefined;
	const trimmed = rawReset.trim();
	if (!trimmed || trimmed === EPOCH_SENTINEL) return undefined;
	const parsedMs = Date.parse(trimmed);
	if (!Number.isFinite(parsedMs) || parsedMs <= 0 || parsedMs <= nowMs) {
		return undefined;
	}
	return trimmed;
}

function conciseError(err: unknown, fallback = "Unable to read Antigravity quota"): string {
	const raw = err instanceof Error ? err.message : typeof err === "string" ? err : fallback;
	const normalized = raw.replace(/\s+/g, " ").trim();
	if (!normalized) return fallback;
	return normalized.length > 240 ? `${normalized.slice(0, 237)}...` : normalized;
}

function isLoopbackHttpUrl(rawUrl: string): boolean {
	try {
		const parsed = new URL(rawUrl);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
		return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
	} catch {
		return false;
	}
}

function mapWindowKind(windowName: unknown): AntigravityQuotaWindowKind {
	const normalized = typeof windowName === "string" ? windowName.trim().toLowerCase() : "";
	if (normalized === "5h") return "session";
	if (normalized === "weekly") return "weekly";
	if (normalized === "monthly") return "monthly";
	return "other";
}

function formatWindowLabel(groupName: unknown, bucket: Record<string, unknown>): string {
	const rawGroup = typeof groupName === "string" ? groupName.trim() : "";
	const bucketId = typeof bucket.id === "string" ? bucket.id.trim().toLowerCase() : "";
	const rawWindow = typeof bucket.window === "string" ? bucket.window.trim() : "";
	const windowLower = rawWindow.toLowerCase();

	let groupLabel = rawGroup;
	if (/^gemini\b/i.test(rawGroup) || bucketId.startsWith("gemini-")) {
		groupLabel = "Gemini";
	} else if (/claude.*gpt/i.test(rawGroup) || bucketId.startsWith("3p-")) {
		groupLabel = "Claude & GPT";
	}

	let windowLabel: string;
	if (windowLower === "5h") {
		windowLabel = "5h";
	} else if (windowLower === "weekly") {
		windowLabel = "Weekly";
	} else if (windowLower === "monthly") {
		windowLabel = "Monthly";
	} else {
		windowLabel = rawWindow || (typeof bucket.name === "string" ? bucket.name.trim() : "") || "Other";
	}

	return groupLabel ? `${groupLabel} · ${windowLabel}` : windowLabel;
}

function parseJsonObjectFromStdout(rawStdout: string): Record<string, unknown> {
	if (typeof rawStdout !== "string") {
		throw new Error("Unexpected agy /usage output: expected string");
	}
	const trimmed = rawStdout.trim();
	if (!trimmed) {
		throw new Error("Empty output from agy /usage");
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		const end = trimmed.lastIndexOf("}");
		if (end === -1) {
			throw new Error(`Invalid JSON from agy /usage: ${trimmed.slice(0, 200)}`);
		}
		let candidate: unknown = null;
		let searchFrom = 0;
		while (searchFrom < end) {
			const start = trimmed.indexOf("{", searchFrom);
			if (start === -1 || start >= end) break;
			try {
				candidate = JSON.parse(trimmed.slice(start, end + 1));
				break;
			} catch {
				searchFrom = start + 1;
			}
		}
		if (!candidate) {
			throw new Error(`Invalid JSON from agy /usage: ${trimmed.slice(0, 200)}`);
		}
		parsed = candidate;
	}

	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("Unexpected agy /usage output: expected JSON object");
	}
	return parsed as Record<string, unknown>;
}

/**
 * Parse and validate the T3 Code bridge `GET /quotas` payload, extracting ONLY
 * the primary account (`id === "antigravity"`). Returns `null` if invalid or missing.
 */
export function parseBridgePrimaryQuota(raw: unknown, nowMs: number = Date.now()): ParsedBridgePrimaryQuota | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const payload = raw as Record<string, unknown>;
	if (payload.version !== 1 || !Array.isArray(payload.accounts)) return null;

	const primary = payload.accounts.find(
		(account): account is Record<string, unknown> =>
			Boolean(account) &&
			typeof account === "object" &&
			!Array.isArray(account) &&
			(account as Record<string, unknown>).id === PRIMARY_ANTIGRAVITY_ACCOUNT_ID,
	);
	if (!primary || !Array.isArray(primary.windows)) return null;

	const windows: AntigravityQuotaWindow[] = [];
	for (const entry of primary.windows) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const item = entry as Record<string, unknown>;
		const id = typeof item.id === "string" ? item.id.trim() : "";
		const label = typeof item.label === "string" ? item.label.trim() : "";
		const kind = item.kind;
		const rawUsed = item.usedPercent;

		if (
			!id ||
			!label ||
			typeof kind !== "string" ||
			!VALID_WINDOW_KINDS.has(kind as AntigravityQuotaWindowKind) ||
			typeof rawUsed !== "number" ||
			!Number.isFinite(rawUsed) ||
			rawUsed < 0 ||
			rawUsed > 100
		) {
			continue;
		}

		const usedPercent = roundTenth(rawUsed);
		const remainingPercent = roundTenth(100 - usedPercent);
		const resetsAt = parseFutureResetIso(item.resetsAt, nowMs);

		const window: AntigravityQuotaWindow = {
			id,
			kind: kind as AntigravityQuotaWindowKind,
			label,
			usedPercent,
			remainingPercent,
			...(resetsAt ? { resetsAt } : {}),
		};
		windows.push(window);
	}

	if (windows.length === 0) return null;

	const accountLabel =
		typeof primary.label === "string" && primary.label.trim()
			? primary.label.trim()
			: PRIMARY_ANTIGRAVITY_ACCOUNT_LABEL;

	return {
		accountId: PRIMARY_ANTIGRAVITY_ACCOUNT_ID,
		accountLabel,
		windows,
	};
}

/**
 * Parse stdout from `agy -p "/usage" --output-format json` into normalized quota windows.
 */
export function parseAgyUsageQuota(rawStdout: string, nowMs: number = Date.now()): AntigravityQuotaWindow[] {
	const payload = parseJsonObjectFromStdout(rawStdout);

	if (typeof payload.status === "string" && payload.status && payload.status !== "SUCCESS") {
		throw new Error(`agy /usage returned status ${payload.status}`);
	}

	const command = payload.command;
	const data = command && typeof command === "object" && !Array.isArray(command) ? (command as Record<string, unknown>).data : null;
	const groups = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>).groups : null;
	if (!Array.isArray(groups)) {
		throw new Error("Unexpected agy /usage output: missing command.data.groups");
	}

	const windows: AntigravityQuotaWindow[] = [];
	for (const rawGroup of groups) {
		if (!rawGroup || typeof rawGroup !== "object" || Array.isArray(rawGroup)) continue;
		const group = rawGroup as Record<string, unknown>;
		if (!Array.isArray(group.buckets)) continue;

		for (const rawBucket of group.buckets) {
			if (!rawBucket || typeof rawBucket !== "object" || Array.isArray(rawBucket)) continue;
			const bucket = rawBucket as Record<string, unknown>;
			const rawFraction = bucket.remaining_fraction;
			const remainingFraction =
				typeof rawFraction === "number"
					? rawFraction
					: typeof rawFraction === "string" && rawFraction.trim() !== ""
						? Number(rawFraction)
						: Number.NaN;

			if (!Number.isFinite(remainingFraction)) {
				throw new Error(`Invalid remaining_fraction for bucket ${String(bucket.id ?? "unknown")}`);
			}

			const clampedRemaining = Math.min(1, Math.max(0, remainingFraction));
			const usedPercent = roundTenth(Math.min(100, Math.max(0, (1 - clampedRemaining) * 100)));
			const remainingPercent = roundTenth(Math.min(100, Math.max(0, clampedRemaining * 100)));
			const fallbackGroup = typeof group.name === "string" && group.name.trim() ? group.name.trim() : "group";
			const fallbackWindow =
				typeof bucket.window === "string" && bucket.window.trim()
					? bucket.window.trim()
					: typeof bucket.name === "string" && bucket.name.trim()
						? bucket.name.trim()
						: "window";
			const id = typeof bucket.id === "string" && bucket.id.trim() ? bucket.id.trim() : `${fallbackGroup}-${fallbackWindow}`;
			const resetsAt = parseFutureResetIso(bucket.reset_time, nowMs);

			windows.push({
				id,
				kind: mapWindowKind(bucket.window),
				label: formatWindowLabel(group.name, bucket),
				usedPercent,
				remainingPercent,
				...(resetsAt ? { resetsAt } : {}),
			});
		}
	}

	return windows;
}

export function buildPrimaryQuotaCliEnv(baseEnv: Record<string, string | undefined> = process.env): NodeJS.ProcessEnv {
	const env = externalCliEnv(baseEnv as NodeJS.ProcessEnv);
	for (const key of REMOVED_ANTIGRAVITY_ENV_KEYS) {
		delete env[key];
	}
	for (const key of Object.keys(env)) {
		if (SCRUBBED_QUOTA_ENV_PATTERN.test(key)) {
			delete env[key];
		}
	}
	return env;
}

function terminateChildProcess(child: ReturnType<typeof spawn>): void {
	if (child.killed || child.exitCode !== null) return;
	try {
		child.kill();
	} catch {
		// Ignore kill errors if the process already exited.
	}
	if (process.platform === "win32" && child.pid) {
		const killTimer = setTimeout(() => {
			if (child.exitCode === null) {
				try {
					const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
						windowsHide: true,
						stdio: "ignore",
					});
					killer.unref();
				} catch {
					// Best-effort cleanup.
				}
			}
		}, 1_000);
		killTimer.unref();
	}
}

function defaultRunCli(binaryPath: string, options: AntigravityQuotaCliRunnerOptions): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(binaryPath, ["-p", "/usage", "--output-format", "json"], {
			env: options.env,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});

		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let stdoutBytes = 0;
		let stderrBytes = 0;
		let settled = false;
		let timedOut = false;
		let authRequired = false;

		const finishError = (err: Error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			reject(err);
		};

		const finishSuccess = (stdout: string) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(stdout);
		};

		const timer = setTimeout(() => {
			timedOut = true;
			terminateChildProcess(child);
			finishError(new Error(`Timed out after ${options.timeoutMs}ms waiting for agy /usage`));
		}, options.timeoutMs);
		timer.unref();

		child.stdout?.on("data", (chunk: Buffer | string) => {
			const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
			stdoutBytes += buf.length;
			if (stdoutBytes > options.maxOutputBytes) {
				terminateChildProcess(child);
				finishError(new Error(`agy /usage stdout exceeded ${options.maxOutputBytes} bytes`));
				return;
			}
			stdoutChunks.push(buf);
			if (!authRequired && AUTH_REQUIRED_PATTERN.test(buf.toString("utf8"))) {
				authRequired = true;
				terminateChildProcess(child);
			}
		});

		child.stderr?.on("data", (chunk: Buffer | string) => {
			const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
			if (stderrBytes < options.maxOutputBytes) {
				const remaining = options.maxOutputBytes - stderrBytes;
				const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
				stderrChunks.push(slice);
				stderrBytes += slice.length;
			}
			if (!authRequired && AUTH_REQUIRED_PATTERN.test(buf.toString("utf8"))) {
				authRequired = true;
				terminateChildProcess(child);
			}
		});

		child.on("error", (err) => {
			finishError(err instanceof Error ? err : new Error(String(err)));
		});

		child.on("close", (code) => {
			if (settled || timedOut) return;
			const stdout = Buffer.concat(stdoutChunks).toString("utf8");
			const stderr = Buffer.concat(stderrChunks).toString("utf8");

			if (authRequired || AUTH_REQUIRED_PATTERN.test(`${stdout}\n${stderr}`)) {
				finishError(new Error("Antigravity CLI authentication required for primary account"));
				return;
			}

			if (code !== 0) {
				const detail = (stderr || stdout).trim().slice(0, 200);
				finishError(new Error(`agy exited with code ${code ?? "unknown"}${detail ? `: ${detail}` : ""}`));
				return;
			}

			finishSuccess(stdout);
		});
	});
}

function cloneQuotaResponse(response: AntigravityQuotaResponse, overrides: Partial<AntigravityQuotaResponse> = {}): AntigravityQuotaResponse {
	return {
		...response,
		windows: response.windows.map((w) => ({ ...w })),
		...overrides,
	};
}

/**
 * Create an injectable primary-account Antigravity quota service with
 * 5-minute TTL caching, singleflight deduplication, and stale-while-error.
 */
export function createAntigravityQuotaService(deps: AntigravityQuotaServiceDeps = {}): AntigravityQuotaService {
	const bridgeUrl = deps.bridgeUrl ?? DEFAULT_BRIDGE_QUOTAS_URL;
	const bridgeTimeoutMs = deps.bridgeTimeoutMs ?? DEFAULT_BRIDGE_TIMEOUT_MS;
	const cliTimeoutMs = deps.cliTimeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
	const cacheTtlMs = deps.cacheTtlMs ?? DEFAULT_QUOTA_CACHE_TTL_MS;
	const maxOutputBytes = deps.maxOutputBytes ?? DEFAULT_CLI_MAX_OUTPUT_BYTES;
	const now = deps.now ?? (() => Date.now());
	const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
	const resolveBinary: () => Promise<ResolvedAntigravityBinary | null> = deps.resolveBinary ?? (async () => {
		const binaryPath = getAntigravityBinary();
		return binaryPath ? { path: binaryPath } : null;
	});
	const runCli = deps.runCli ?? defaultRunCli;
	const baseEnv = deps.baseEnv ?? (() => process.env);

	let lastSuccess: AntigravityQuotaResponse | null = null;
	let lastSuccessAtMs: number | null = null;
	let inFlightRead: Promise<AntigravityQuotaResponse> | null = null;
	let inFlightRefresh: Promise<AntigravityQuotaResponse> | null = null;

	function recordSuccess(response: AntigravityQuotaResponse): AntigravityQuotaResponse {
		const stored = cloneQuotaResponse(response, { stale: false, error: null });
		lastSuccess = stored;
		lastSuccessAtMs = now();
		return cloneQuotaResponse(stored);
	}

	function staleOrUnavailable(reason: string): AntigravityQuotaResponse {
		if (lastSuccess) {
			return cloneQuotaResponse(lastSuccess, {
				stale: true,
				error: reason,
			});
		}
		return {
			available: false,
			source: "none",
			accountId: PRIMARY_ANTIGRAVITY_ACCOUNT_ID,
			accountLabel: PRIMARY_ANTIGRAVITY_ACCOUNT_LABEL,
			windows: [],
			fetchedAt: null,
			stale: false,
			error: reason,
		};
	}

	async function tryBridge(): Promise<AntigravityQuotaResponse> {
		if (!isLoopbackHttpUrl(bridgeUrl)) {
			throw new Error("Bridge URL must be a loopback HTTP endpoint");
		}
		if (typeof fetchImpl !== "function") {
			throw new Error("Fetch is unavailable");
		}

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(new Error("Bridge request timed out")), bridgeTimeoutMs);
		timer.unref?.();

		try {
			const response = await fetchImpl(bridgeUrl, {
				method: "GET",
				headers: { accept: "application/json" },
				signal: controller.signal,
			});
			if (!response.ok) {
				throw new Error(`Bridge returned HTTP ${response.status}`);
			}
			const json: unknown = await response.json();
			const parsed = parseBridgePrimaryQuota(json, now());
			if (!parsed) {
				throw new Error("Bridge response missing valid primary antigravity quota");
			}
			return {
				available: true,
				source: "bridge",
				accountId: parsed.accountId,
				accountLabel: parsed.accountLabel,
				windows: parsed.windows,
				fetchedAt: new Date(now()).toISOString(),
				stale: false,
				error: null,
			};
		} finally {
			clearTimeout(timer);
		}
	}

	async function tryCli(): Promise<AntigravityQuotaResponse> {
		const resolved = await resolveBinary();
		if (!resolved || resolved.kind === "legacy-server") {
			throw new Error("Antigravity CLI ('agy') is not installed");
		}

		const env = buildPrimaryQuotaCliEnv(baseEnv());
		const stdout = await runCli(resolved.path, {
			timeoutMs: cliTimeoutMs,
			maxOutputBytes,
			env,
		});
		const windows = parseAgyUsageQuota(stdout, now());
		if (windows.length === 0) {
			throw new Error("Antigravity CLI returned no quota windows");
		}
		return {
			available: true,
			source: "cli",
			accountId: PRIMARY_ANTIGRAVITY_ACCOUNT_ID,
			accountLabel: PRIMARY_ANTIGRAVITY_ACCOUNT_LABEL,
			windows,
			fetchedAt: new Date(now()).toISOString(),
			stale: false,
			error: null,
		};
	}

	async function executeNormalRead(): Promise<AntigravityQuotaResponse> {
		const errors: string[] = [];
		try {
			return recordSuccess(await tryBridge());
		} catch (err) {
			errors.push(`Bridge: ${conciseError(err)}`);
		}

		try {
			return recordSuccess(await tryCli());
		} catch (err) {
			errors.push(`CLI: ${conciseError(err)}`);
		}

		return staleOrUnavailable(errors.join("; "));
	}

	async function executeManualRefresh(): Promise<AntigravityQuotaResponse> {
		const errors: string[] = [];
		try {
			return recordSuccess(await tryCli());
		} catch (err) {
			errors.push(`CLI: ${conciseError(err)}`);
		}

		// Never POST /refresh on the bridge (that would refresh all 4 accounts).
		// Only read GET /quotas as a passive fallback if the primary CLI fails.
		try {
			return recordSuccess(await tryBridge());
		} catch (err) {
			errors.push(`Bridge: ${conciseError(err)}`);
		}

		return staleOrUnavailable(errors.join("; "));
	}

	async function getQuota(options: { refresh?: boolean } = {}): Promise<AntigravityQuotaResponse> {
		const refresh = options.refresh === true;

		if (refresh) {
			if (inFlightRefresh) return inFlightRefresh;
			const promise = executeManualRefresh().finally(() => {
				if (inFlightRefresh === promise) {
					inFlightRefresh = null;
				}
			});
			inFlightRefresh = promise;
			return promise;
		}

		if (lastSuccess && lastSuccessAtMs !== null && now() - lastSuccessAtMs < cacheTtlMs) {
			return cloneQuotaResponse(lastSuccess, { stale: false, error: null });
		}

		if (inFlightRefresh) return inFlightRefresh;
		if (inFlightRead) return inFlightRead;

		const promise = executeNormalRead().finally(() => {
			if (inFlightRead === promise) {
				inFlightRead = null;
			}
		});
		inFlightRead = promise;
		return promise;
	}

	return { getQuota };
}

const SINGLETON_KEY = Symbol.for("lh.antigravity.quotaService");

function getSingletonService(): AntigravityQuotaService {
	const g = globalThis as typeof globalThis & { [SINGLETON_KEY]?: AntigravityQuotaService };
	if (!g[SINGLETON_KEY]) {
		g[SINGLETON_KEY] = createAntigravityQuotaService();
	}
	return g[SINGLETON_KEY];
}

/**
 * Fetch primary-account (`id === "antigravity"`) quota via the singleton service.
 * Never throws; always returns a valid `AntigravityQuotaResponse`.
 */
export async function getAntigravityPrimaryQuota(options?: { refresh?: boolean }): Promise<AntigravityQuotaResponse> {
	try {
		return await getSingletonService().getQuota(options);
	} catch (err) {
		return {
			available: false,
			source: "none",
			accountId: PRIMARY_ANTIGRAVITY_ACCOUNT_ID,
			accountLabel: PRIMARY_ANTIGRAVITY_ACCOUNT_LABEL,
			windows: [],
			fetchedAt: null,
			stale: false,
			error: conciseError(err),
		};
	}
}
