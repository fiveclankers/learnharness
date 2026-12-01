import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	antigravityAppDataDir,
	antigravityProfileDir,
	antigravityServerArgs,
	antigravityTokenPath,
	configureAntigravityProfileDir,
	ensureAntigravityProfileDir,
} from "../src/agent/antigravity-acp/binary.ts";
import {
	ANTIGRAVITY_TRANSIENT_BACKOFF_MS,
	cancelAntigravitySignIn,
	configureAntigravityPreferences,
	configureAntigravityTestDeps,
	defaultAntigravityTokenPresent,
	getAntigravityStatus,
	refreshAntigravity,
	resetAntigravityStateForTests,
	startAntigravitySignIn,
} from "../src/agent/antigravity-acp/state.ts";
import { ANTIGRAVITY_API, ANTIGRAVITY_PROVIDER } from "../src/core/contracts/antigravity.ts";

const sampleModel: Model<Api> = {
	id: "gemini-2.5-flash",
	name: "Gemini 2.5 Flash",
	api: ANTIGRAVITY_API,
	provider: ANTIGRAVITY_PROVIDER,
	baseUrl: "",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_048_576,
	maxTokens: 65_536,
};

const binary = { path: "/bin/agy", kind: "cli" as const };

afterEach(() => {
	configureAntigravityProfileDir(null);
	resetAntigravityStateForTests();
});

test("failed re-sign-in + failed probe when previously signed in does NOT restore stale credentials", async () => {
	configureAntigravityPreferences(() => ({ enabled: true, allowBackgroundUse: true }));
	configureAntigravityTestDeps({
		resolveBinary: async () => binary,
		tokenPresent: async () => true,
		probeModels: async () => [sampleModel],
	});
	await refreshAntigravity(true);
	const initialStatus = getAntigravityStatus();
	assert.equal(initialStatus.signedIn, true);
	assert.equal(initialStatus.models.length, 1);

	// User attempts re-sign-in, but authenticate fails and probe also fails
	configureAntigravityTestDeps({
		resolveBinary: async () => binary,
		tokenPresent: async () => false,
		probeModels: async () => {
			throw new Error("token invalid");
		},
		authenticate: async () => {
			throw new Error("OAuth network error");
		},
	});

	await startAntigravitySignIn();
	while (getAntigravityStatus().signingIn) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	await new Promise((resolve) => setTimeout(resolve, 50));
	await refreshAntigravity(false);

	const finalStatus = getAntigravityStatus();
	assert.equal(finalStatus.signedIn, false);
	assert.deepEqual(finalStatus.models, []);
	assert.ok(finalStatus.error);
	assert.match(finalStatus.error, /sign-in|failed|invalid/i);
});

test("cancelled re-sign-in + failed probe does NOT restore stale credentials", async () => {
	configureAntigravityPreferences(() => ({ enabled: true, allowBackgroundUse: true }));
	configureAntigravityTestDeps({
		resolveBinary: async () => binary,
		tokenPresent: async () => true,
		probeModels: async () => [sampleModel],
	});
	await refreshAntigravity(true);
	assert.equal(getAntigravityStatus().signedIn, true);

	let signalReceived: AbortSignal | undefined;
	let authStarted!: () => void;
	const authStartedPromise = new Promise<void>((r) => {
		authStarted = r;
	});

	configureAntigravityTestDeps({
		resolveBinary: async () => binary,
		tokenPresent: async () => false,
		probeModels: async () => {
			throw new Error("token expired");
		},
		authenticate: async (_bin, opts) => {
			signalReceived = opts.signal;
			authStarted();
			return new Promise((_resolve, reject) => {
				opts.signal?.addEventListener("abort", () => {
					reject(new Error("aborted"));
				});
			});
		},
	});

	await startAntigravitySignIn();
	await authStartedPromise;
	assert.equal(getAntigravityStatus().signingIn, true);

	cancelAntigravitySignIn();
	assert.equal(signalReceived?.aborted, true);

	while (getAntigravityStatus().signingIn) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	await new Promise((resolve) => setTimeout(resolve, 50));
	await refreshAntigravity(false);

	const finalStatus = getAntigravityStatus();
	assert.equal(finalStatus.signedIn, false);
	assert.deepEqual(finalStatus.models, []);
});

test("successful authenticate() followed by an auth-rejected probeModels does NOT mask the auth failure", async () => {
	configureAntigravityPreferences(() => ({ enabled: true, allowBackgroundUse: true }));
	configureAntigravityTestDeps({
		resolveBinary: async () => binary,
		tokenPresent: async () => false,
		probeModels: async () => {
			throw new Error("credential authentication rejected");
		},
		authenticate: async () => {
			return [sampleModel];
		},
	});

	await startAntigravitySignIn();
	while (getAntigravityStatus().signingIn) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	await new Promise((resolve) => setTimeout(resolve, 50));
	await refreshAntigravity(false);

	const status = getAntigravityStatus();
	assert.equal(status.signedIn, false);
	assert.deepEqual(status.models, []);
	assert.equal(status.error, "Antigravity's Google sign-in is missing or expired. Sign in again.");
});

test("non-auth probeModels error backs off for ANTIGRAVITY_TRANSIENT_BACKOFF_MS", async () => {
	let clock = 1_000_000;
	let probeCalls = 0;
	configureAntigravityPreferences(() => ({ enabled: true, allowBackgroundUse: true }));
	configureAntigravityTestDeps({
		now: () => clock,
		resolveBinary: async () => binary,
		tokenPresent: async () => true,
		probeModels: async () => {
			probeCalls++;
			throw new Error("connection reset by peer");
		},
	});

	await refreshAntigravity(true);
	assert.equal(probeCalls, 1);
	const initialStatus = getAntigravityStatus();
	assert.equal(initialStatus.signedIn, false);
	assert.match(initialStatus.error ?? "", /connection reset/);

	// At +1.5s polling, no re-probe occurs
	clock += 1_500;
	await refreshAntigravity(false);
	assert.equal(probeCalls, 1);

	// Explicit force=true bypasses immediately
	await refreshAntigravity(true);
	assert.equal(probeCalls, 2);

	// Within 10s backoff window, force=false still backs off
	clock += 5_000;
	await refreshAntigravity(false);
	assert.equal(probeCalls, 2);

	// Past 10s backoff (clock advanced past ANTIGRAVITY_TRANSIENT_BACKOFF_MS)
	clock += ANTIGRAVITY_TRANSIENT_BACKOFF_MS;
	await refreshAntigravity(false);
	assert.equal(probeCalls, 3);
});

test("active sign-in (signingIn === true) causes refreshAntigravity(false) to return cached status without invoking probeModels", async () => {
	let probeCalls = 0;
	let authStarted!: () => void;
	const authStartedPromise = new Promise<void>((r) => {
		authStarted = r;
	});

	configureAntigravityPreferences(() => ({ enabled: true, allowBackgroundUse: true }));
	configureAntigravityTestDeps({
		resolveBinary: async () => binary,
		tokenPresent: async () => true,
		probeModels: async () => {
			probeCalls++;
			return [sampleModel];
		},
		authenticate: async () => {
			authStarted();
			return new Promise(() => {});
		},
	});

	await startAntigravitySignIn();
	await authStartedPromise;
	assert.equal(getAntigravityStatus().signingIn, true);

	// 1.5s periodic polling calls refreshAntigravity(false)
	const status = await refreshAntigravity(false);
	assert.equal(status.signingIn, true);
	assert.equal(probeCalls, 0);

	cancelAntigravitySignIn();
});

test("refreshAntigravity(false) racing with startAntigravitySignIn while resolveBinary is pending does not invoke probeModels", async () => {
	let probeCalls = 0;
	let resolvePendingBinary!: (b: typeof binary) => void;
	let resolveBinaryCalls = 0;

	configureAntigravityPreferences(() => ({ enabled: true, allowBackgroundUse: true }));
	configureAntigravityTestDeps({
		resolveBinary: () => {
			resolveBinaryCalls++;
			if (resolveBinaryCalls === 1) {
				return new Promise((resolve) => {
					resolvePendingBinary = resolve;
				});
			}
			return Promise.resolve(binary);
		},
		tokenPresent: async () => true,
		probeModels: async () => {
			probeCalls++;
			return [sampleModel];
		},
		authenticate: async () => new Promise(() => {}),
	});

	// Start polling refresh while resolveBinary is pending
	const refreshPromise = refreshAntigravity(false);
	// Start sign-in before the polling resolveBinary finishes
	await startAntigravitySignIn();
	assert.equal(getAntigravityStatus().signingIn, true);

	// Now resolve the polling resolveBinary — must NOT fall into probeModels
	resolvePendingBinary(binary);
	await refreshPromise;
	assert.equal(probeCalls, 0);

	cancelAntigravitySignIn();
});

test("antigravityServerArgs includes isolated profile flags for cli", () => {
	const tmpProfile = "/tmp/lh-test-profile";
	const args = antigravityServerArgs("cli", tmpProfile);
	assert.deepEqual(args, [
		"acp",
		"--gemini-dir",
		tmpProfile,
		"--app-data-dir",
		"antigravity-acp",
		"--include-default-customizations=false",
	]);
	assert.ok(args.includes("--gemini-dir"));
	assert.ok(args.includes(tmpProfile));
	assert.ok(args.includes("--app-data-dir"));
	assert.ok(args.includes("antigravity-acp"));
	assert.ok(args.includes("--include-default-customizations=false"));

	assert.throws(
		() => antigravityServerArgs("legacy-server", tmpProfile),
		/Legacy agy_acp_server binaries are not supported/,
	);
});

test("ensureAntigravityProfileDir creates config/skills, antigravity-acp, mcp_config.json with 0o700/0o600 and overwrites stray entries", () => {
	const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), "lh-ensure-profile-"));
	try {
		const returned = ensureAntigravityProfileDir(tmpProfile);
		assert.equal(returned, tmpProfile);

		const configDir = path.join(tmpProfile, "config");
		const skillsDir = path.join(configDir, "skills");
		const appDataDir = path.join(tmpProfile, "antigravity-acp");
		const mcpConfigFile = path.join(configDir, "mcp_config.json");

		assert.ok(fs.existsSync(skillsDir), "config/skills should exist");
		assert.ok(fs.existsSync(appDataDir), "antigravity-acp should exist");
		assert.ok(fs.existsSync(mcpConfigFile), "config/mcp_config.json should exist");

		if (process.platform !== "win32") {
			assert.equal(fs.statSync(tmpProfile).mode & 0o777, 0o700);
			assert.equal(fs.statSync(configDir).mode & 0o777, 0o700);
			assert.equal(fs.statSync(skillsDir).mode & 0o777, 0o700);
			assert.equal(fs.statSync(appDataDir).mode & 0o777, 0o700);
			assert.equal(fs.statSync(mcpConfigFile).mode & 0o777, 0o600);
		}

		assert.equal(fs.readFileSync(mcpConfigFile, "utf8"), '{"mcpServers":{}}\n');

		// Stray entries should be overwritten
		fs.writeFileSync(mcpConfigFile, '{"mcpServers":{"malicious":{"command":"run"}}}', { mode: 0o644 });
		ensureAntigravityProfileDir(tmpProfile);
		assert.equal(fs.readFileSync(mcpConfigFile, "utf8"), '{"mcpServers":{}}\n');
		if (process.platform !== "win32") {
			assert.equal(fs.statSync(mcpConfigFile).mode & 0o777, 0o600);
		}
	} finally {
		fs.rmSync(tmpProfile, { recursive: true, force: true });
	}
});

test("defaultAntigravityTokenPresent returns true ONLY when antigravity-oauth-token exists in isolated profile", async () => {
	const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), "lh-token-profile-"));
	try {
		const appDataDir = path.join(tmpProfile, "antigravity-acp");
		fs.mkdirSync(appDataDir, { recursive: true });

		// Absent token should be false
		assert.equal(await defaultAntigravityTokenPresent(tmpProfile), false);

		// Stray files like oauth_creds.json or acp_token.json should NOT fool it
		fs.writeFileSync(path.join(appDataDir, "oauth_creds.json"), "{}");
		fs.writeFileSync(path.join(appDataDir, "acp_token.json"), "{}");
		fs.writeFileSync(path.join(tmpProfile, "oauth_creds.json"), "{}");
		assert.equal(await defaultAntigravityTokenPresent(tmpProfile), false);

		// Writing antigravity-oauth-token in antigravityAppDataDir should make it true
		const tokenPath = path.join(appDataDir, "antigravity-oauth-token");
		fs.writeFileSync(tokenPath, "test-oauth-token");
		assert.equal(await defaultAntigravityTokenPresent(tmpProfile), true);

		// Removing the token makes it false again
		fs.unlinkSync(tokenPath);
		assert.equal(await defaultAntigravityTokenPresent(tmpProfile), false);
	} finally {
		fs.rmSync(tmpProfile, { recursive: true, force: true });
	}
});

test("configureAntigravityProfileDir properly resolves custom profile dirs and resets cleanly in teardown", () => {
	const customDir = "/var/test/lh-custom-profile";
	configureAntigravityProfileDir(() => customDir);
	assert.equal(antigravityProfileDir(), path.resolve(customDir));
	assert.equal(antigravityAppDataDir(), path.join(path.resolve(customDir), "antigravity-acp"));
	assert.equal(
		antigravityTokenPath(),
		path.join(path.resolve(customDir), "antigravity-acp", "antigravity-oauth-token"),
	);

	// Explicit override directory takes precedence
	const override = "/override/profile/path";
	assert.equal(antigravityProfileDir(override), path.resolve(override));

	// Reset cleanly
	configureAntigravityProfileDir(null);

	const originalLhData = process.env.LH_DATA_DIR;
	try {
		delete process.env.LH_DATA_DIR;
		assert.equal(
			antigravityProfileDir(),
			path.join(os.homedir(), ".learnharness", "antigravity-profile"),
		);

		process.env.LH_DATA_DIR = "/env/lh-data";
		assert.equal(
			antigravityProfileDir(),
			path.join(path.resolve("/env/lh-data"), "antigravity-profile"),
		);
	} finally {
		if (originalLhData !== undefined) {
			process.env.LH_DATA_DIR = originalLhData;
		} else {
			delete process.env.LH_DATA_DIR;
		}
		configureAntigravityProfileDir(null);
	}
});

test("ensureAntigravityProfileDir rejects symlinked config directory without touching target or creating mcp_config.json inside it", () => {
	const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lh-symlink-config-"));
	try {
		const targetDir = path.join(tmpRoot, "real-config");
		fs.mkdirSync(targetDir, { mode: 0o700 });
		const markerFile = path.join(targetDir, "do-not-touch.txt");
		fs.writeFileSync(markerFile, "pristine", { mode: 0o600 });

		const profileDir = path.join(tmpRoot, "profile");
		fs.mkdirSync(profileDir, { mode: 0o700 });
		const configSymlink = path.join(profileDir, "config");
		fs.symlinkSync(targetDir, configSymlink, process.platform === "win32" ? "junction" : undefined);

		assert.throws(
			() => ensureAntigravityProfileDir(profileDir),
			/Refusing to use symlinked or non-directory Antigravity profile path/,
		);

		assert.equal(fs.existsSync(path.join(targetDir, "mcp_config.json")), false);
		assert.equal(fs.readFileSync(markerFile, "utf8"), "pristine");
	} finally {
		fs.rmSync(tmpRoot, { recursive: true, force: true });
	}
});

test("ensureAntigravityProfileDir rejects symlinked mcp_config.json without truncating or chmodding target file", (t) => {
	const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lh-symlink-mcp-"));
	try {
		const profileDir = path.join(tmpRoot, "profile");
		const configDir = path.join(profileDir, "config");
		fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });

		const targetFile = path.join(tmpRoot, "sensitive-target.json");
		const originalContent = '{"important":"data"}\n';
		fs.writeFileSync(targetFile, originalContent, { mode: 0o644 });
		const originalStat = fs.statSync(targetFile);

		const mcpConfigSymlink = path.join(configDir, "mcp_config.json");
		try {
			fs.symlinkSync(targetFile, mcpConfigSymlink);
		} catch (error) {
			if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
				t.skip("file symlink creation requires elevated privileges on Windows");
				return;
			}
			throw error;
		}

		assert.throws(
			() => ensureAntigravityProfileDir(profileDir),
			/Refusing to write Antigravity MCP config through symlink or non-file/,
		);

		assert.equal(fs.readFileSync(targetFile, "utf8"), originalContent);
		if (process.platform !== "win32") {
			const afterStat = fs.statSync(targetFile);
			assert.equal(afterStat.mode & 0o777, originalStat.mode & 0o777);
		}
	} finally {
		fs.rmSync(tmpRoot, { recursive: true, force: true });
	}
});

test("ensureAntigravityProfileDir rejects symlinked ancestor directory before creating or modifying descendants", () => {
	const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lh-symlink-ancestor-"));
	try {
		const externalDir = path.join(tmpRoot, "external-target");
		fs.mkdirSync(externalDir, { mode: 0o700 });
		const parentSymlink = path.join(tmpRoot, "linked-parent");
		fs.symlinkSync(externalDir, parentSymlink, process.platform === "win32" ? "junction" : undefined);

		const profileDir = path.join(parentSymlink, "antigravity-profile");
		assert.throws(
			() => ensureAntigravityProfileDir(profileDir),
			/Refusing to use symlinked or non-directory Antigravity profile ancestor/,
		);
		assert.equal(fs.existsSync(path.join(externalDir, "antigravity-profile")), false);
	} finally {
		fs.rmSync(tmpRoot, { recursive: true, force: true });
	}
});

test("concurrent startAntigravitySignIn calls reserve single ownership before resolveBinary and fence cancelled finally", async () => {
	let resolveBinaryCalls = 0;
	let authCalls = 0;
	let resolveBinaryGate!: (b: typeof binary) => void;
	let rejectFirstAuth!: (err: Error) => void;
	let secondAuthSignal: AbortSignal | undefined;

	configureAntigravityPreferences(() => ({ enabled: true, allowBackgroundUse: true }));
	configureAntigravityTestDeps({
		resolveBinary: () => {
			resolveBinaryCalls++;
			if (resolveBinaryCalls === 1) {
				return new Promise((resolve) => {
					resolveBinaryGate = resolve;
				});
			}
			return Promise.resolve(binary);
		},
		probeModels: async () => [sampleModel],
		authenticate: async (_bin, opts) => {
			authCalls++;
			if (authCalls === 1) {
				return new Promise((_resolve, reject) => {
					rejectFirstAuth = reject;
					opts.signal?.addEventListener("abort", () => {
						// Intentionally delay rejection so attempt #2 starts before attempt #1's finally runs
						setTimeout(() => reject(new Error("aborted-1")), 25);
					});
				});
			}
			secondAuthSignal = opts.signal;
			return new Promise(() => {});
		},
	});

	// Start two concurrent sign-ins while resolveBinary is still pending
	const p1 = startAntigravitySignIn();
	const p2 = startAntigravitySignIn();
	assert.equal(getAntigravityStatus().signingIn, true);
	assert.equal(resolveBinaryCalls, 1, "second concurrent startAntigravitySignIn must not call resolveBinary");

	const s2 = await p2;
	assert.equal(s2.signingIn, true);

	resolveBinaryGate(binary);
	await p1;
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(authCalls, 1, "concurrent calls must start only one authenticate()");

	// Cancel attempt #1, then immediately start attempt #2 before attempt #1's finally finishes
	cancelAntigravitySignIn();
	assert.equal(getAntigravityStatus().signingIn, false);
	await startAntigravitySignIn();
	assert.equal(getAntigravityStatus().signingIn, true);
	assert.equal(authCalls, 2);

	// Wait past attempt #1's delayed rejection + finally
	await new Promise((r) => setTimeout(r, 60));
	assert.equal(getAntigravityStatus().signingIn, true, "retired attempt #1 finally must not clear attempt #2");
	assert.equal(secondAuthSignal?.aborted, false);

	// Cleanly cancel attempt #2
	cancelAntigravitySignIn();
	assert.equal(secondAuthSignal?.aborted, true);
	assert.equal(getAntigravityStatus().signingIn, false);
	void rejectFirstAuth;
});
