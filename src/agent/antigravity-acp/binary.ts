import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildAntigravityChildEnv } from "./env.ts";

export type AntigravityBinaryKind = "cli" | "legacy-server";

export interface ResolvedAntigravityBinary {
	path: string;
	kind: AntigravityBinaryKind;
}

const MODERN_NAMES = process.platform === "win32" ? ["agy.exe", "antigravity.exe"] : ["agy", "antigravity"];
const LEGACY_NAMES = process.platform === "win32" ? ["agy_acp_server.exe"] : ["agy_acp_server.par", "agy_acp_server"];

function knownDirs(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, homeDir: string): string[] {
	if (platform === "win32") {
		const localAppData = env.LOCALAPPDATA ?? path.win32.join(homeDir, "AppData", "Local");
		return [
			path.win32.join(localAppData, "Programs", "antigravity"),
			path.win32.join(localAppData, "antigravity", "bin"),
			path.win32.join(homeDir, ".local", "opt", "agy-acp", "current"),
			path.win32.join(homeDir, ".local", "bin"),
		];
	}
	return [
		path.posix.join(homeDir, ".local", "opt", "agy-acp", "current"),
		path.posix.join(homeDir, ".gemini", "antigravity-cli", "bin"),
		path.posix.join(homeDir, ".antigravity", "bin"),
		path.posix.join(homeDir, ".local", "bin"),
		"/opt/homebrew/bin",
		"/usr/local/bin",
		...(env.USER ? [path.posix.join("/etc/profiles/per-user", env.USER, "bin")] : []),
		path.posix.join(homeDir, ".nix-profile", "bin"),
		"/run/current-system/sw/bin",
	];
}

function isExecutableFile(candidate: string): boolean {
	try {
		fs.accessSync(candidate, fs.constants.X_OK);
		return fs.statSync(candidate).isFile();
	} catch {
		return false;
	}
}

function isElectronIdeTarget(candidate: string): boolean {
	const normalizedCand = candidate.replace(/\\/g, "/").toLowerCase();
	if (normalizedCand.includes("/opt/antigravity/") || normalizedCand.startsWith("/opt/antigravity/") || /\.app(\/|$)/.test(normalizedCand)) {
		return true;
	}
	try {
		const real = fs.realpathSync(candidate);
		const normalized = real.replace(/\\/g, "/").toLowerCase();
		if (normalized.includes("/opt/antigravity/") || normalized.startsWith("/opt/antigravity/") || /\.app(\/|$)/.test(normalized)) {
			return true;
		}
		const dir = path.dirname(real);
		if (
			fs.existsSync(path.join(/* turbopackIgnore: true */ dir, "resources.pak")) ||
			fs.existsSync(path.join(/* turbopackIgnore: true */ dir, "resources", "app.asar")) ||
			fs.existsSync(path.join(/* turbopackIgnore: true */ dir, "LICENSE.electron.txt"))
		) {
			return true;
		}
		return false;
	} catch {
		return false;
	}
}

function resolveFromDirs(
	dirs: readonly string[],
	names: readonly string[],
	paths: path.PlatformPath,
	isExecutable: (p: string) => boolean,
): string | null {
	for (const name of names) {
		const isAntigravityCandidate = path.basename(name).toLowerCase().startsWith("antigravity");
		for (const dir of dirs) {
			const candidate = paths.resolve(dir, name);
			if (isAntigravityCandidate && isElectronIdeTarget(candidate)) {
				continue;
			}
			if (isExecutable(candidate)) return candidate;
		}
	}
	return null;
}

function loginShellPath(env: NodeJS.ProcessEnv): Promise<string[]> {
	if (process.platform === "win32") return Promise.resolve([]);
	const sanitizedEnv = buildAntigravityChildEnv(env);
	const shell = sanitizedEnv.SHELL && sanitizedEnv.SHELL.startsWith("/") ? sanitizedEnv.SHELL : "/bin/sh";
	const start = "__LH_PATH_START__";
	const end = "__LH_PATH_END__";
	return new Promise((resolve) => {
		execFile(
			shell,
			["-lc", `printf "${start}%s${end}" "$PATH"`],
			{ timeout: 3_000, env: sanitizedEnv },
			(error, stdout) => {
				if (error || typeof stdout !== "string") {
					resolve([]);
					return;
				}
				const a = stdout.indexOf(start);
				const b = stdout.indexOf(end, a + start.length);
				if (a < 0 || b < 0) {
					resolve([]);
					return;
				}
				resolve(stdout.slice(a + start.length, b).split(path.posix.delimiter).filter(Boolean));
			},
		);
	});
}

export function classifyAntigravityBinary(filePath: string): AntigravityBinaryKind {
	const base = path.basename(filePath).toLowerCase();
	return base.includes("agy_acp_server") ? "legacy-server" : "cli";
}

const PROFILE_DIR_KEY = Symbol.for("lh.antigravity.profileDir");

export function configureAntigravityProfileDir(resolver: (() => string) | null): void {
	const g = globalThis as typeof globalThis & { [PROFILE_DIR_KEY]?: (() => string) | null };
	g[PROFILE_DIR_KEY] = resolver;
}

export function antigravityProfileDir(overrideDir?: string): string {
	if (overrideDir) {
		return path.resolve(/* turbopackIgnore: true */ overrideDir);
	}
	const g = globalThis as typeof globalThis & { [PROFILE_DIR_KEY]?: (() => string) | null };
	const resolver = g[PROFILE_DIR_KEY];
	if (resolver) {
		return path.resolve(/* turbopackIgnore: true */ resolver());
	}
	const lhDataDir = process.env.LH_DATA_DIR?.trim();
	if (lhDataDir) {
		return path.join(/* turbopackIgnore: true */ path.resolve(/* turbopackIgnore: true */ lhDataDir), "antigravity-profile");
	}
	return path.join(/* turbopackIgnore: true */ os.homedir(), ".learnharness", "antigravity-profile");
}

export function antigravityAppDataDir(profileDir = antigravityProfileDir()): string {
	return path.join(/* turbopackIgnore: true */ profileDir, "antigravity-acp");
}

export function antigravityWorkspaceDir(profileDir = antigravityProfileDir()): string {
	return path.join(/* turbopackIgnore: true */ path.resolve(/* turbopackIgnore: true */ profileDir), "workspace");
}

export function antigravityTokenPath(profileDir = antigravityProfileDir()): string {
	return path.join(/* turbopackIgnore: true */ antigravityAppDataDir(profileDir), "antigravity-oauth-token");
}

export function antigravityServerArgs(kind: AntigravityBinaryKind, profileDir = antigravityProfileDir()): string[] {
	if (kind === "legacy-server") {
		throw new Error(
			"Legacy agy_acp_server binaries are not supported because they cannot run in an isolated LearnHarness profile. Install the modern 'agy' CLI instead.",
		);
	}
	return ["acp", "--gemini-dir", profileDir, "--app-data-dir", "antigravity-acp", "--include-default-customizations=false"];
}

function ensureSafeAncestors(targetDir: string): void {
	const resolved = path.resolve(/* turbopackIgnore: true */ targetDir);
	const { root } = path.parse(resolved);
	const relative = resolved.slice(root.length);
	const segments = relative.split(path.sep).filter(Boolean);
	let current = root;
	for (let i = 0; i < segments.length - 1; i++) {
		current = path.join(/* turbopackIgnore: true */ current, segments[i]!);
		let stat: fs.Stats | null = null;
		try {
			stat = fs.lstatSync(current);
		} catch (err: unknown) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
				throw err;
			}
		}
		if (stat) {
			if (stat.isSymbolicLink() || !stat.isDirectory()) {
				throw new Error(`Refusing to use symlinked or non-directory Antigravity profile ancestor: ${current}`);
			}
		} else {
			fs.mkdirSync(current, { mode: 0o700 });
			stat = fs.lstatSync(current);
			if (stat.isSymbolicLink() || !stat.isDirectory()) {
				throw new Error(`Refusing to use symlinked or non-directory Antigravity profile ancestor: ${current}`);
			}
		}
	}
}

function ensureSafeDir(dirPath: string): void {
	let stat: fs.Stats | null = null;
	try {
		stat = fs.lstatSync(dirPath);
	} catch (err: unknown) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
			throw err;
		}
	}
	if (stat) {
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			throw new Error(`Refusing to use symlinked or non-directory Antigravity profile path: ${dirPath}`);
		}
	} else {
		fs.mkdirSync(dirPath, { mode: 0o700 });
		stat = fs.lstatSync(dirPath);
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			throw new Error(`Refusing to use symlinked or non-directory Antigravity profile path: ${dirPath}`);
		}
	}
	if (process.platform !== "win32") {
		fs.chmodSync(dirPath, 0o700);
	}
}

export function ensureAntigravityProfileDir(profileDir = antigravityProfileDir()): string {
	const resolvedProfileDir = path.resolve(/* turbopackIgnore: true */ profileDir);
	const configDir = path.join(/* turbopackIgnore: true */ resolvedProfileDir, "config");
	const skillsDir = path.join(/* turbopackIgnore: true */ configDir, "skills");
	const appDataDir = antigravityAppDataDir(resolvedProfileDir);
	const workspaceDir = antigravityWorkspaceDir(resolvedProfileDir);

	ensureSafeAncestors(resolvedProfileDir);
	ensureSafeDir(resolvedProfileDir);
	ensureSafeDir(configDir);
	ensureSafeDir(skillsDir);
	ensureSafeDir(appDataDir);
	ensureSafeDir(workspaceDir);

	const mcpConfigPath = path.join(/* turbopackIgnore: true */ configDir, "mcp_config.json");
	const expectedMcpConfig = '{"mcpServers":{}}\n';

	let fileStat: fs.Stats | null = null;
	try {
		fileStat = fs.lstatSync(mcpConfigPath);
	} catch (err: unknown) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
			throw err;
		}
	}
	if (fileStat && (fileStat.isSymbolicLink() || !fileStat.isFile())) {
		throw new Error(`Refusing to write Antigravity MCP config through symlink or non-file: ${mcpConfigPath}`);
	}

	const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
	const fd = fs.openSync(mcpConfigPath, fs.constants.O_RDWR | fs.constants.O_CREAT | noFollow, 0o600);
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile()) {
			throw new Error(`Refusing to write Antigravity MCP config through symlink or non-file: ${mcpConfigPath}`);
		}
		const buf = Buffer.alloc(stat.size);
		if (stat.size > 0) {
			fs.readSync(fd, buf, 0, stat.size, 0);
		}
		const existing = buf.toString("utf8");
		if (existing !== expectedMcpConfig) {
			fs.ftruncateSync(fd, 0);
			fs.writeSync(fd, expectedMcpConfig, 0, "utf8");
		}
		if (process.platform !== "win32") {
			fs.fchmodSync(fd, 0o600);
		}
	} finally {
		fs.closeSync(fd);
	}

	return profileDir;
}

export interface BinaryResolverOptions {
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	homeDir?: string;
	isExecutable?: (filePath: string) => boolean;
	getShellPath?: () => Promise<string[]>;
}

export async function resolveAntigravityBinary(options: BinaryResolverOptions = {}): Promise<ResolvedAntigravityBinary | null> {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const homeDir = options.homeDir ?? os.homedir();
	const isExecutable = options.isExecutable ?? isExecutableFile;
	const paths = platform === "win32" ? path.win32 : path.posix;

	const override = env.AGY_ACP_BIN?.trim();
	if (override) {
		const resolved = path.isAbsolute(override) ? override : paths.resolve(override);
		if (isExecutable(resolved)) {
			if (classifyAntigravityBinary(resolved) === "legacy-server") return null;
			return { path: resolved, kind: classifyAntigravityBinary(resolved) };
		}
		return null;
	}

	const pathDirs = (env.PATH ?? "").split(paths.delimiter).filter(Boolean);
	const known = knownDirs(platform, env, homeDir);
	const allNames = MODERN_NAMES;

	const direct = resolveFromDirs([...pathDirs, ...known], allNames, paths, isExecutable);
	if (direct) return { path: direct, kind: classifyAntigravityBinary(direct) };

	const shellDirs = await (options.getShellPath ?? (() => loginShellPath(env)))();
	if (shellDirs.length > 0) {
		const fromShell = resolveFromDirs(shellDirs, allNames, paths, isExecutable);
		if (fromShell) return { path: fromShell, kind: classifyAntigravityBinary(fromShell) };
	}

	return null;
}
