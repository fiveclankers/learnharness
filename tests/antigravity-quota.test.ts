import assert from "node:assert/strict";
import { test } from "node:test";
import { GET as getAntigravityQuotaRoute } from "../app/api/antigravity/quota/route.ts";
import {
	buildPrimaryQuotaCliEnv,
	createAntigravityQuotaService,
	parseAgyUsageQuota,
	parseBridgePrimaryQuota,
} from "../src/server/antigravity-quota.ts";

const NOW_MS = Date.parse("2026-12-01T20:00:00Z");

const SAMPLE_CLI_STDOUT = JSON.stringify({
	status: "SUCCESS",
	command: {
		data: {
			groups: [
				{
					name: "Gemini Models",
					buckets: [
						{
							id: "gemini-weekly",
							name: "Gemini Weekly",
							window: "weekly",
							remaining_fraction: 0.894,
							reset_time: "2026-12-08T06:16:34Z",
						},
						{
							id: "gemini-5h",
							name: "Gemini 5h",
							window: "5h",
							remaining_fraction: 0.906,
							reset_time: "2026-12-01T23:37:26Z",
						},
					],
				},
				{
					name: "Claude and GPT models",
					buckets: [
						{
							id: "3p-weekly",
							name: "3p Weekly",
							window: "weekly",
							remaining_fraction: 0.5,
							reset_time: "2026-12-02T13:46:42Z",
						},
						{
							id: "3p-5h",
							name: "3p 5h",
							window: "5h",
							remaining_fraction: 1,
							reset_time: "1970-01-01T00:00:00Z",
						},
					],
				},
			],
		},
	},
});

const FOUR_ACCOUNT_BRIDGE_PAYLOAD = {
	version: 1,
	accounts: [
		{
			id: "antigravity_2",
			label: "Personal 2",
			windows: [{ id: "gemini-5h", kind: "session", label: "Gemini · 5h", usedPercent: 99 }],
		},
		{
			id: "antigravity_3",
			label: "Shared",
			windows: [{ id: "gemini-5h", kind: "session", label: "Gemini · 5h", usedPercent: 88 }],
		},
		{
			id: "antigravity",
			label: "Antigravity",
			windows: [
				{
					id: "gemini-weekly",
					kind: "weekly",
					label: "Gemini · Weekly",
					usedPercent: 10.6,
					resetsAt: "2026-12-08T06:16:34Z",
				},
				{
					id: "gemini-5h",
					kind: "session",
					label: "Gemini · 5h",
					usedPercent: 9.4,
					resetsAt: "2026-12-01T23:37:26Z",
				},
				{
					id: "3p-weekly",
					kind: "weekly",
					label: "Claude & GPT · Weekly",
					usedPercent: 50,
					resetsAt: "2026-12-02T13:46:42Z",
				},
				{
					id: "3p-5h",
					kind: "session",
					label: "Claude & GPT · 5h",
					usedPercent: 0,
				},
			],
		},
		{
			id: "antigravity_4",
			label: "Shared Family",
			windows: [{ id: "gemini-5h", kind: "session", label: "Gemini · 5h", usedPercent: 77 }],
		},
	],
};

test("1. Bridge 4-account payload with primary account in non-first position returns ONLY primary windows", async () => {
	const parsed = parseBridgePrimaryQuota(FOUR_ACCOUNT_BRIDGE_PAYLOAD, NOW_MS);
	assert.ok(parsed);
	assert.equal(parsed.accountId, "antigravity");
	assert.equal(parsed.accountLabel, "Antigravity");
	assert.equal(parsed.windows.length, 4);
	assert.deepEqual(parsed.windows[0], {
		id: "gemini-weekly",
		kind: "weekly",
		label: "Gemini · Weekly",
		usedPercent: 10.6,
		remainingPercent: 89.4,
		resetsAt: "2026-12-08T06:16:34Z",
	});
	assert.deepEqual(parsed.windows[3], {
		id: "3p-5h",
		kind: "session",
		label: "Claude & GPT · 5h",
		usedPercent: 0,
		remainingPercent: 100,
	});

	let cliCalls = 0;
	const service = createAntigravityQuotaService({
		now: () => NOW_MS,
		fetchImpl: (async () =>
			Response.json(FOUR_ACCOUNT_BRIDGE_PAYLOAD, { status: 200 })) as unknown as typeof fetch,
		resolveBinary: async () => ({ path: "agy", kind: "cli" }),
		runCli: async () => {
			cliCalls++;
			return SAMPLE_CLI_STDOUT;
		},
	});

	const result = await service.getQuota();
	assert.equal(cliCalls, 0);
	assert.equal(result.available, true);
	assert.equal(result.source, "bridge");
	assert.equal(result.accountId, "antigravity");
	assert.equal(result.accountLabel, "Antigravity");
	assert.equal(result.stale, false);
	assert.equal(result.error, null);
	assert.equal(result.fetchedAt, new Date(NOW_MS).toISOString());
	assert.equal(result.windows.length, 4);
});

test("2. Missing primary account, invalid version, or malformed bridge windows fall back to CLI", async () => {
	assert.equal(
		parseBridgePrimaryQuota(
			{
				version: 2,
				accounts: [{ id: "antigravity", label: "Antigravity", windows: [{ id: "g", kind: "session", label: "G", usedPercent: 10 }] }],
			},
			NOW_MS,
		),
		null,
	);
	assert.equal(
		parseBridgePrimaryQuota(
			{
				version: 1,
				accounts: [{ id: "antigravity_2", label: "Secondary", windows: [{ id: "g", kind: "session", label: "G", usedPercent: 10 }] }],
			},
			NOW_MS,
		),
		null,
	);
	assert.equal(
		parseBridgePrimaryQuota(
			{
				version: 1,
				accounts: [{ id: "antigravity", label: "Antigravity", windows: [{ id: "g", kind: "session", label: "G", usedPercent: 150 }] }],
			},
			NOW_MS,
		),
		null,
	);

	const badPayloads = [
		{ version: 99, accounts: FOUR_ACCOUNT_BRIDGE_PAYLOAD.accounts },
		{ version: 1, accounts: FOUR_ACCOUNT_BRIDGE_PAYLOAD.accounts.filter((a) => a.id !== "antigravity") },
		{
			version: 1,
			accounts: [
				{
					id: "antigravity",
					label: "Antigravity",
					windows: [{ id: "bad", kind: "unknown_kind", label: "Bad", usedPercent: 10 }],
				},
			],
		},
	];

	for (const payload of badPayloads) {
		let cliCalls = 0;
		const service = createAntigravityQuotaService({
			now: () => NOW_MS,
			fetchImpl: (async () => Response.json(payload, { status: 200 })) as unknown as typeof fetch,
			resolveBinary: async () => ({ path: "C:\\agy.exe", kind: "cli" }),
			runCli: async () => {
				cliCalls++;
				return SAMPLE_CLI_STDOUT;
			},
		});

		const result = await service.getQuota();
		assert.equal(cliCalls, 1);
		assert.equal(result.available, true);
		assert.equal(result.source, "cli");
		assert.equal(result.accountId, "antigravity");
		assert.equal(result.windows.length, 4);
	}
});

test("3. Bridge offline falls back to CLI, parses groups/buckets, filters epoch/past resetsAt, and rounds percentages", async () => {
	const noisyStdout = [
		"[debug] checking keyring...",
		"{not json log line}",
		JSON.stringify({
			status: "SUCCESS",
			command: {
				data: {
					groups: [
						{
							name: "Gemini Models",
							buckets: [
								{
									id: "gemini-weekly",
									name: "Gemini Weekly",
									window: "weekly",
									remaining_fraction: 0.6667,
									reset_time: "2026-12-08T06:16:34Z",
								},
								{
									id: "gemini-5h",
									name: "Gemini 5h",
									window: "5h",
									remaining_fraction: 0.906,
									reset_time: "2026-12-01T19:00:00Z", // in the past relative to NOW_MS
								},
							],
						},
						{
							name: "Claude and GPT models",
							buckets: [
								{
									id: "3p-weekly",
									name: "3p Weekly",
									window: "weekly",
									remaining_fraction: 0.5,
									reset_time: "2026-12-02T13:46:42Z",
								},
								{
									id: "3p-5h",
									name: "3p 5h",
									window: "5h",
									remaining_fraction: 1,
									reset_time: "1970-01-01T00:00:00Z", // epoch placeholder
								},
							],
						},
					],
				},
			},
		}),
		"[debug] done",
	].join("\n");

	const parsed = parseAgyUsageQuota(noisyStdout, NOW_MS);
	assert.deepEqual(parsed, [
		{
			id: "gemini-weekly",
			kind: "weekly",
			label: "Gemini · Weekly",
			usedPercent: 33.3,
			remainingPercent: 66.7,
			resetsAt: "2026-12-08T06:16:34Z",
		},
		{
			id: "gemini-5h",
			kind: "session",
			label: "Gemini · 5h",
			usedPercent: 9.4,
			remainingPercent: 90.6,
		},
		{
			id: "3p-weekly",
			kind: "weekly",
			label: "Claude & GPT · Weekly",
			usedPercent: 50,
			remainingPercent: 50,
			resetsAt: "2026-12-02T13:46:42Z",
		},
		{
			id: "3p-5h",
			kind: "session",
			label: "Claude & GPT · 5h",
			usedPercent: 0,
			remainingPercent: 100,
		},
	]);

	const service = createAntigravityQuotaService({
		now: () => NOW_MS,
		fetchImpl: (async () => {
			throw new Error("connect ECONNREFUSED 127.0.0.1:47821");
		}) as unknown as typeof fetch,
		resolveBinary: async () => ({ path: "C:\\agy.exe", kind: "cli" }),
		runCli: async () => noisyStdout,
	});

	const result = await service.getQuota();
	assert.equal(result.available, true);
	assert.equal(result.source, "cli");
	assert.equal(result.windows.length, 4);
	assert.equal(result.windows[0]?.resetsAt, "2026-12-08T06:16:34Z");
	assert.equal("resetsAt" in result.windows[1]!, false);
	assert.equal("resetsAt" in result.windows[3]!, false);
});

test("4. CLI timeout / error with prior cached success returns stale: true with last windows + error string", async () => {
	let clockMs = NOW_MS;
	let bridgeOnline = true;
	let cliShouldFail = false;

	const service = createAntigravityQuotaService({
		now: () => clockMs,
		cacheTtlMs: 300_000,
		fetchImpl: (async () => {
			if (!bridgeOnline) {
				throw new Error("connect ECONNREFUSED 127.0.0.1:47821");
			}
			return Response.json(FOUR_ACCOUNT_BRIDGE_PAYLOAD, { status: 200 });
		}) as unknown as typeof fetch,
		resolveBinary: async () => ({ path: "C:\\agy.exe", kind: "cli" }),
		runCli: async () => {
			if (cliShouldFail) {
				throw new Error("Timed out after 20000ms waiting for agy /usage");
			}
			return SAMPLE_CLI_STDOUT;
		},
	});

	// Initial successful read via bridge
	const initial = await service.getQuota();
	assert.equal(initial.available, true);
	assert.equal(initial.source, "bridge");
	assert.equal(initial.stale, false);

	// Advance past 5m TTL, both bridge and CLI fail
	clockMs += 300_001;
	bridgeOnline = false;
	cliShouldFail = true;

	const staleResult = await service.getQuota();
	assert.equal(staleResult.available, true);
	assert.equal(staleResult.source, "bridge");
	assert.equal(staleResult.stale, true);
	assert.equal(staleResult.fetchedAt, new Date(NOW_MS).toISOString());
	assert.equal(staleResult.windows.length, 4);
	assert.match(staleResult.error ?? "", /Timed out after 20000ms/);

	// Without prior cached success, returns available: false, source: "none"
	const coldService = createAntigravityQuotaService({
		now: () => clockMs,
		fetchImpl: (async () => {
			throw new Error("ECONNREFUSED");
		}) as unknown as typeof fetch,
		resolveBinary: async () => ({ path: "C:\\agy.exe", kind: "cli" }),
		runCli: async () => {
			throw new Error("Timed out after 20000ms waiting for agy /usage");
		},
	});
	const unavailable = await coldService.getQuota();
	assert.equal(unavailable.available, false);
	assert.equal(unavailable.source, "none");
	assert.equal(unavailable.accountId, "antigravity");
	assert.equal(unavailable.accountLabel, "Antigravity");
	assert.deepEqual(unavailable.windows, []);
	assert.equal(unavailable.fetchedAt, null);
	assert.equal(unavailable.stale, false);
	assert.match(unavailable.error ?? "", /Timed out/);
});

test("5. 5-minute TTL caching + singleflight concurrency deduplicates parallel calls", async () => {
	let clockMs = NOW_MS;
	let fetchCount = 0;
	let releaseFetch!: () => void;
	const fetchGate = new Promise<void>((resolve) => {
		releaseFetch = resolve;
	});

	const service = createAntigravityQuotaService({
		now: () => clockMs,
		cacheTtlMs: 300_000,
		fetchImpl: (async () => {
			fetchCount++;
			await fetchGate;
			return Response.json(FOUR_ACCOUNT_BRIDGE_PAYLOAD, { status: 200 });
		}) as unknown as typeof fetch,
		resolveBinary: async () => null,
	});

	// Launch two concurrent calls while cold -> singleflight shares one fetch
	const p1 = service.getQuota();
	const p2 = service.getQuota();
	releaseFetch();
	const [r1, r2] = await Promise.all([p1, p2]);
	assert.equal(fetchCount, 1);
	assert.equal(r1.available, true);
	assert.equal(r2.available, true);

	// Within 5 minutes -> served from cache without calling fetch again
	clockMs += 299_999;
	const r3 = await service.getQuota();
	assert.equal(fetchCount, 1);
	assert.equal(r3.stale, false);
	assert.equal(r3.windows.length, 4);

	// Past 5 minutes -> revalidates
	clockMs += 2;
	const r4 = await service.getQuota();
	assert.equal(fetchCount, 2);
	assert.equal(r4.available, true);
});

test("6. Manual refresh: true bypasses cache, invokes primary-only CLI, and never calls bridge /refresh", async () => {
	let clockMs = NOW_MS;
	const requestedUrls: string[] = [];
	let cliCalls = 0;

	const service = createAntigravityQuotaService({
		now: () => clockMs,
		cacheTtlMs: 300_000,
		fetchImpl: (async (input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			requestedUrls.push(url);
			return Response.json(FOUR_ACCOUNT_BRIDGE_PAYLOAD, { status: 200 });
		}) as unknown as typeof fetch,
		resolveBinary: async () => ({ path: "C:\\agy.exe", kind: "cli" }),
		runCli: async () => {
			cliCalls++;
			return SAMPLE_CLI_STDOUT;
		},
	});

	// Populate cache from bridge
	const initial = await service.getQuota();
	assert.equal(initial.source, "bridge");
	assert.equal(requestedUrls.length, 1);
	assert.equal(cliCalls, 0);

	// Manual refresh within TTL: must bypass cache, call CLI directly, and NEVER call bridge /refresh or /quotas
	clockMs += 1_000;
	const refreshed = await service.getQuota({ refresh: true });
	assert.equal(refreshed.available, true);
	assert.equal(refreshed.source, "cli");
	assert.equal(cliCalls, 1);
	assert.equal(requestedUrls.length, 1);
	assert.equal(
		requestedUrls.some((u) => u.includes("/refresh")),
		false,
	);
});

test("buildPrimaryQuotaCliEnv keeps USERPROFILE/HOME while scrubbing ANTIGRAVITY_*/AGY_*/GEMINI_HOME/T3_*/SSH_*", () => {
	const env = buildPrimaryQuotaCliEnv({
		USERPROFILE: "C:\\Users\\cat",
		HOME: "C:\\Users\\cat",
		PATH: "C:\\Windows\\System32",
		ANTIGRAVITY_OAUTH_TOKEN: "secret",
		ANTIGRAVITY_CUSTOM: "1",
		AGY_ACP_BIN: "custom",
		AGY_CUSTOM: "2",
		GEMINI_HOME: "C:\\alt",
		T3_ACP_MCP_NODE: "node.exe",
		T3CODE_TOKEN: "secret",
		SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
	});

	assert.equal(env.USERPROFILE, "C:\\Users\\cat");
	assert.equal(env.HOME, "C:\\Users\\cat");
	assert.equal(env.PATH, "C:\\Windows\\System32");
	assert.equal(env.ANTIGRAVITY_OAUTH_TOKEN, undefined);
	assert.equal(env.ANTIGRAVITY_CUSTOM, undefined);
	assert.equal(env.AGY_ACP_BIN, undefined);
	assert.equal(env.AGY_CUSTOM, undefined);
	assert.equal(env.GEMINI_HOME, undefined);
	assert.equal(env.T3_ACP_MCP_NODE, undefined);
	assert.equal(env.T3CODE_TOKEN, undefined);
	assert.equal(env.SSH_CONNECTION, undefined);
});

test("Non-loopback bridgeUrl is rejected without calling fetch and falls back to CLI", async () => {
	let fetchCalled = false;
	const service = createAntigravityQuotaService({
		bridgeUrl: "https://evil.example.com/quotas",
		now: () => NOW_MS,
		fetchImpl: (async () => {
			fetchCalled = true;
			return Response.json(FOUR_ACCOUNT_BRIDGE_PAYLOAD, { status: 200 });
		}) as unknown as typeof fetch,
		resolveBinary: async () => ({ path: "C:\\agy.exe", kind: "cli" }),
		runCli: async () => SAMPLE_CLI_STDOUT,
	});

	const res = await service.getQuota();
	assert.equal(fetchCalled, false);
	assert.equal(res.available, true);
	assert.equal(res.source, "cli");
});

test("Route GET /api/antigravity/quota passes refresh flag and sets Cache-Control: no-store", async () => {
	const key = Symbol.for("lh.antigravity.quotaService");
	const g = globalThis as Record<symbol, unknown>;
	const previous = g[key];
	const calls: Array<{ refresh?: boolean }> = [];
	g[key] = {
		getQuota: async (opts: { refresh?: boolean } = {}) => {
			calls.push(opts);
			return {
				available: true,
				source: opts.refresh ? "cli" : "bridge",
				accountId: "antigravity",
				accountLabel: "Antigravity",
				windows: [],
				fetchedAt: new Date(NOW_MS).toISOString(),
				stale: false,
				error: null,
			};
		},
	};

	try {
		const res1 = await getAntigravityQuotaRoute(new Request("http://localhost:3000/api/antigravity/quota"));
		assert.equal(res1.status, 200);
		assert.equal(res1.headers.get("Cache-Control"), "no-store");
		const body1 = (await res1.json()) as { source: string };
		assert.equal(body1.source, "bridge");

		const res2 = await getAntigravityQuotaRoute(new Request("http://localhost:3000/api/antigravity/quota?refresh=1"));
		assert.equal(res2.headers.get("Cache-Control"), "no-store");
		const body2 = (await res2.json()) as { source: string };
		assert.equal(body2.source, "cli");

		const res3 = await getAntigravityQuotaRoute(new Request("http://localhost:3000/api/antigravity/quota?refresh=true"));
		const body3 = (await res3.json()) as { source: string };
		assert.equal(body3.source, "cli");

		assert.deepEqual(calls, [{ refresh: false }, { refresh: true }, { refresh: true }]);
	} finally {
		if (previous === undefined) {
			delete g[key];
		} else {
			g[key] = previous;
		}
	}
});
