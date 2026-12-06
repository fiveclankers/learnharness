/**
 * The AuthStore adapter (auth-keys wave, 2026-09-19): the flat {VAR: value}
 * auth.json map at config.AUTH_FILE — the SAME file the Electron app has
 * always hand-edited (owner decision: option A — same file, env-located,
 * zero migration). 0600, atomic writes, hand-edits keep working (the file
 * is re-read from disk on every access).
 *
 * The server (src/server/keys.ts) is the only intended writer: it applies
 * shape validation before setAuthVar and env precedence on top of
 * authVars(). Ordinary reads never throw (absent/corrupt file = {} =
 * "no keys yet"); every write reads strictly (only an absent file is {})
 * so an unreadable or corrupt record is never overwritten as {}.
 * All writes preserve unrelated JSON values, including entries not yet
 * understood by this version. Only the ordinary read projection filters
 * out non-string values.
 */

import fs from "node:fs";
import path from "node:path";
import { AUTH_FILE } from "../../config.ts";
import type { AuthStore } from "../core/ports.ts";
import { CUSTOM_PROVIDER } from "../core/auth-keys.ts";
import { CUSTOM_AUTH_BINDING, customBindingAuthKey, customCredentialAuthKey, isReservedCustomAuthKey, parseCustomAuthBinding, type CustomAuthBinding } from "../core/custom-provider-auth.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";

/** Storage failures happen before the atomic replacement commits. The
 * HTTP adapter may report that no changes were saved without disclosing
 * file contents, locations or filesystem errors. */
export class AuthStorageError extends Error {
	constructor(readonly code?: string) { super("Authorization storage unavailable"); }
}

/** ENOENT can also mean a dangling symlink in the file or its ancestors.
 * Confirm that the nearest existing parent is a usable directory, as for
 * the strict settings reader. */
function authFileIsAbsent(): boolean {
	let candidate = AUTH_FILE;
	for (;;) {
		try { fs.lstatSync(/* turbopackIgnore: true */ candidate); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
			const parent = path.dirname(candidate);
			if (parent === candidate) return false;
			candidate = parent;
			continue;
		}
		if (candidate === AUTH_FILE) return false;
		try {
			if (!fs.statSync(/* turbopackIgnore: true */ candidate).isDirectory()) return false;
			fs.accessSync(/* turbopackIgnore: true */ candidate, fs.constants.R_OK | fs.constants.X_OK);
			return true;
		} catch { return false; }
	}
}

/** The strict read behind every write: only an absent file is {}. An
 * unreadable, corrupt or non-object file throws, so a hand-edit typo is
 * never rewritten as a one-key file (issue #523). */
function readStoredMap(): Record<string, unknown> {
	let text: string;
	try {
		text = fs.readFileSync(AUTH_FILE, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT" && authFileIsAbsent()) return {};
		throw new AuthStorageError();
	}
	let raw: unknown;
	try { raw = JSON.parse(text); } catch { throw new AuthStorageError(); }
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new AuthStorageError();
	return raw as Record<string, unknown>;
}

/** The ordinary string projection: non-string values drop. */
function stringVars(raw: Record<string, unknown>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(raw).filter(([, v]) => typeof v === "string") as [string, string][],
	);
}

/** The flat string→string map, or {} for absent/corrupt/non-object. */
function readMap(): Record<string, string> {
	try {
		return stringVars(readStoredMap());
	} catch {
		return {}; // absent or corrupt — the documented state is "no keys yet"
	}
}

/** Write the map atomically at mode 0600: a partial write must never
 *  leave a 0644 file (secrets) or a truncated JSON (looks like "no keys").
 *  atomic-write.ts sets the mode on the temp file before the rename, so
 *  the mode never exists relaxed on the final path. */
function writeMap(map: Record<string, unknown>): void {
	try {
		fs.mkdirSync(path.dirname(AUTH_FILE), { recursive: true });
		writeFileAtomicSync(AUTH_FILE, `${JSON.stringify(map, null, "\t")}\n`, { mode: 0o600 });
	} catch (error) {
		throw new AuthStorageError((error as NodeJS.ErrnoException).code);
	}
}

export const authStore: AuthStore = {
	authVars() {
		return readMap();
	},
	setAuthVar(name, value) {
		assertOrdinaryVar(name);
		const map = readStoredMap();
		Object.defineProperty(map, name, { value, enumerable: true, configurable: true, writable: true });
		writeMap(map);
	},
	deleteAuthVar(name) {
		assertOrdinaryVar(name);
		const map = readStoredMap();
		if (!Object.hasOwn(map, name)) return; // absent = silent success, idempotent
		delete map[name];
		writeMap(map);
	},
};

/** Custom reads/writes additionally validate the reserved credential pair. */
function readCustomMap(): Record<string, unknown> {
	const map = readStoredMap();
	for (const [name, value] of Object.entries(map)) {
		if (name === CUSTOM_AUTH_BINDING || name.startsWith(`${CUSTOM_AUTH_BINDING}__`)) {
			if (!parseCustomAuthBinding(value)) throw new Error("Invalid custom authorization record");
		} else if (isReservedCustomAuthKey(name) && typeof value !== "string") {
			throw new Error("Invalid custom credential record");
		}
	}
	return map;
}
function assertOrdinaryVar(name: string): void {
	if (isReservedCustomAuthKey(name)) throw new Error("Use the custom endpoint editor");
}
/** One provider's immutable file snapshot. Keyless callers never invoke fileKey(). */
export function readCustomAuth(id: string = CUSTOM_PROVIDER.id) {
	const map = readCustomMap();
	const bindingKey = customBindingAuthKey(id);
	const credentialKey = customCredentialAuthKey(id);
	return {
		binding: Object.hasOwn(map, bindingKey) ? parseCustomAuthBinding(map[bindingKey]) : undefined,
		fileKey: () => (Object.hasOwn(map, credentialKey) ? (map[credentialKey] as string | undefined) : undefined),
	};
}
/** Replace just one provider's custom pair in ONE existing atomic record write. */
export function writeCustomAuth(id: string = CUSTOM_PROVIDER.id, binding?: CustomAuthBinding, fileKey?: string): void {
	const map = readCustomMap();
	const bindingKey = customBindingAuthKey(id);
	const credentialKey = customCredentialAuthKey(id);
	if (binding && !parseCustomAuthBinding(JSON.stringify(binding))) throw new Error("Invalid custom authorization record");
	if (fileKey === undefined) delete map[credentialKey];
	else Object.defineProperty(map, credentialKey, { value: fileKey, enumerable: true, configurable: true, writable: true });
	if (binding === undefined) delete map[bindingKey];
	else Object.defineProperty(map, bindingKey, { value: JSON.stringify(binding), enumerable: true, configurable: true, writable: true });
	writeMap(map);
}
