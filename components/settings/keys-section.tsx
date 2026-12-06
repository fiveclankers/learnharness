"use client";
/**
 * The Keys section (wave-5 polish, 2026-09-21 — owner design): a MINIMAL
 * key-value table. Provider left, masked key right, no description hints
 * (they took too much space), the "Get a key ↗" link a tiny muted guest.
 * Clicking a writable row unfolds a paste field + Save (+ Delete for a
 * file-sourced value) beneath it; Esc or a second click folds it away.
 * The Add-provider control is the LAST ROW of the table and uses the
 * app's shared dropdown look (ProviderMenuList — fuzzy search over the
 * 33 pi-ai providers).
 *
 * Owner rulings carried in:
 *  - Env-owned rows (a real environment variable owns the name — dev
 *    .env.local or launch env) render READ-ONLY + dimmed, no paste field:
 *    a paste box on a key the UI cannot make live would mislead.
 *  - OpenRouter is NOT special: one provider among 33, a row only when
 *    stored, otherwise it lives in the Add dropdown like everyone else.
 *  - Providers groups API keys, subscriptions, dictation and search.
 *    Unknown variables stay masked/read-only at the end of Model API keys.
 *
 * API: GET /api/keys (masked statuses + the providers array), PUT
 * /api/keys/:id (shape-gated 400s land inline), DELETE. Saves take
 * effect immediately. Plaintext never returns from the store.
 */

import { useEffect, useRef, useState } from "react";
import {
	AUTH_KEYS,
	CUSTOM_MODEL_DEFAULT_CONTEXT_WINDOW,
	CUSTOM_MODEL_DEFAULT_MAX_TOKENS,
	CUSTOM_PROVIDER,
	normalizeBaseUrl,
	type AuthKeyStatus,
	type AuthProviderInfo,
	type CustomModel,
	type CustomModelOverride,
} from "@/src/core";
import { SettingsGroup } from "./controls.tsx";
import { SubscriptionConnections } from "./subscription-connections.tsx";
import { ClaudeCodeInstallationStatus } from "./claude-code-status.tsx";
import { AntigravityConnection } from "./antigravity-connection.tsx";
import { ProviderMenuList } from "./model-menu.tsx";
import { useInteractionLayer, useInteractionLayers, useOptionalInteractionLayers } from "@/components/interaction-layers";
import { isInteractionScopeEligible } from "@/components/plugin-input-focus";
import { MenuShell } from "@/components/menu-shell";
import { notifySettingsSaved } from "@/components/settings-signal";
import { DictationLanguageSetting } from "@/components/dictation-language";

/** One pi-ai provider with plain API-key auth (the Platform seam —
 *  derived from pi-ai's own env-key table; no drift possible). */
export type ProviderKeyInfo = AuthProviderInfo;

interface KeysResponse {
	keys: AuthKeyStatus[];
	providers?: ProviderKeyInfo[];
}

/** The custom endpoint's non-secret status (GET /api/custom-provider). */
interface CustomStatus {
	id: string;
	label: string;
	keyReuseRequired: boolean;
	revision: string;
	authMode: "keyless" | "apiKey";
	keySource: "env" | "file" | "none";
	baseUrl: string;
	models: CustomModel[];
	/** User pins by model id (context / max output / thinking). */
	overrides: Record<string, CustomModelOverride>;
	manualModels: string[];
	keyPresent: boolean;
}

interface CustomStatusesResponse {
	revision: string;
	providers: CustomStatus[];
}

function normalizeCustomStatus(raw: Partial<CustomStatus>, revision: string): CustomStatus {
	return {
		id: raw.id ?? CUSTOM_PROVIDER.id,
		label: raw.label ?? CUSTOM_PROVIDER.label,
		keyReuseRequired: Boolean(raw.keyReuseRequired),
		revision,
		authMode: raw.authMode ?? "keyless",
		keySource: raw.keySource ?? "none",
		baseUrl: raw.baseUrl ?? "",
		models: raw.models ?? [],
		overrides: raw.overrides ?? {},
		manualModels: raw.manualModels ?? [],
		keyPresent: Boolean(raw.keyPresent),
	};
}

async function readCustomStatuses(inspectKey = false): Promise<CustomStatusesResponse> {
	const response = await fetch(`/api/custom-provider${inspectKey ? "?authMode=apiKey" : ""}`);
	if (!response.ok) throw new Error("Unable to load custom configuration.");
	const revision = response.headers.get("etag") ?? "";
	const body = (await response.json()) as { providers?: Partial<CustomStatus>[] } & Partial<CustomStatus>;
	if (Array.isArray(body.providers)) {
		return { revision, providers: body.providers.map((p) => normalizeCustomStatus(p, revision)) };
	}
	const providers = body.baseUrl ? [normalizeCustomStatus(body, revision)] : [];
	return { revision, providers };
}

/** The curated tools group, pinned by id (the catalog owns the copy;
 *  these ids are the contract). Derived from the catalog (search wave,
 *  2026-09-20: the Google CSE pair retired, Tavily + Brave joined) — the
 *  section can never drift from core/auth-keys.ts again. */
const TOOL_IDS = AUTH_KEYS.map((k) => k.id) as readonly string[];

/** The custom endpoint's synthetic Add-provider entry (offered only while unconfigured). */
export const CUSTOM_PROVIDER_INFO: ProviderKeyInfo = {
	id: CUSTOM_PROVIDER.id,
	envVar: CUSTOM_PROVIDER.envVar,
	label: CUSTOM_PROVIDER.label,
};

/** The classification driving the table groups. Pure — exported for
 *  tests. OpenRouter is un-pinned (wave-5 owner ruling): no synthesis,
 *  no special row — it rides the same provider classification. */
export function classifyKeys(
	statuses: readonly AuthKeyStatus[],
	providers: readonly ProviderKeyInfo[] | undefined,
): {
	/** Stored provider keys (env or file), in GET order. */
	providerRows: AuthKeyStatus[];
	/** The curated tools rows (synthesized when absent — always shown,
	 *  they carry the docs links a first boot needs). */
	toolRows: AuthKeyStatus[];
	/** Unknown file vars — preserved, read-only. */
	unknownRows: AuthKeyStatus[];
	/** Providers without a stored key — the Add dropdown's options. */
	addable: ProviderKeyInfo[];
} {
	const byId = new Map(statuses.map((s) => [s.id, s]));
	const isTool = (id: string) => (TOOL_IDS as readonly string[]).includes(id);
	const providerEnv = new Set((providers ?? []).flatMap(({ envVar, legacyEnvVar }) =>
		legacyEnvVar ? [envVar, legacyEnvVar] : [envVar]));
	const synth = (id: string): AuthKeyStatus => ({
		id,
		info: null,
		present: false,
		masked: null,
		source: "none",
		shadowedByEnv: false,
	});
	const providerRows: AuthKeyStatus[] = [];
	const unknownRows: AuthKeyStatus[] = [];
	for (const s of statuses) {
		if (isTool(s.id)) continue;
		// The custom endpoint's key has its OWN home (the Custom endpoint
		// section), so it never shows here — not as a provider row, not as an
		// "other stored variable".
		if (s.id === CUSTOM_PROVIDER.envVar) continue;
		if (providerEnv.has(s.id) || (!s.info && providers === undefined)) providerRows.push(s);
		else if (!s.info) unknownRows.push(s);
		// (pre-interlude catalogs: a curated-but-unclassified status still
		// renders as a provider row so nothing disappears)
		else providerRows.push(s);
	}
	return {
		providerRows,
		toolRows: TOOL_IDS.map((id) => byId.get(id) ?? synth(id)),
		unknownRows,
		addable: (providers ?? []).filter((p) => !byId.has(p.envVar)),
	};
}

/** A key row names its credential, not whichever provider sorts first.
 * Pi exposes Zen and Go separately but both read OPENCODE_API_KEY. */
export function providerKeyLabel(id: string, providers: readonly ProviderKeyInfo[] | undefined): string | undefined {
	const matches = providers?.filter((p) => p.envVar === id);
	if (matches?.some((p) => p.id === "opencode") && matches.some((p) => p.id === "opencode-go")) return "OpenCode (Zen / Go)";
	if (providers?.some((p) => p.legacyEnvVar === id)) {
		if (id === "QWEN_TOKEN_PLAN_API_KEY") return "Qwen Token Plan";
		if (id === "QWEN_TOKEN_PLAN_CN_API_KEY") return "Qwen Token Plan CN";
	}
	return matches?.[0]?.label;
}

/** The minimal status line, e.g. "…ab12 · 64 chars" (" · env" marks an
 *  environment-owned value — the row itself is read-only then). Pure. */
export function keyStatusLine(status: AuthKeyStatus): string {
	if (!status.present || !status.masked) return "not set";
	const tail = status.masked.replace(/ \((\d+) chars\)$/, "");
	const chars = status.masked.match(/\((\d+) chars\)$/)?.[1] ?? "?";
	return `${tail} · ${chars}${status.source === "env" ? " · env" : ""}`;
}

/** One table row: label left, tiny docs link + status right. Writable
 *  rows click-unfold an editor beneath (owner interaction); env-owned
 *  rows are dimmed and read-only (a paste box there would mislead). */
function KeyTableRow({
	label,
	docsUrl,
	status,
	expanded,
	onToggle,
	onSave,
	onDelete,
	onCancel,
	testid,
}: {
	label: string;
	/** The "Get a key ↗" target — curated keys carry one. */
	docsUrl?: string;
	status: AuthKeyStatus;
	expanded: boolean;
	onToggle: () => void;
	onSave: (value: string) => Promise<string | null>;
	onDelete?: () => Promise<string | null>;
	/** Folds the editor (owner, fix wave: the way OUT of a paste prompt
	 *  must be visible — Cancel beside Save/Delete, not only Esc). */
	onCancel: () => void;
	testid: string;
}) {
	const envOwned = status.source === "env";
	const [value, setValue] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	async function save() {
		if (!value.trim() || busy) return;
		setBusy(true);
		setError(null);
		try {
			const err = await onSave(value);
			if (err) setError(err);
			else setValue("");
		} catch (e: unknown) {
			setError(e instanceof Error ? e.message : "Save failed. Check your connection.");
		} finally {
			setBusy(false);
		}
	}

	async function handleDelete() {
		if (!onDelete || busy) return;
		setBusy(true);
		setError(null);
		try {
			const err = await onDelete();
			if (err) setError(err);
		} catch (e: unknown) {
			setError(e instanceof Error ? e.message : "Delete failed. Check your connection.");
		} finally {
			setBusy(false);
		}
	}

	// INLINE editing (owner, fix wave: "type the keys in line — more
	// table-like"): the expanded row becomes the editor itself — label
	// left, the paste field filling the middle, Save | Cancel (| Delete)
	// right — instead of a second line beneath the row.
	if (expanded && !envOwned) {
		return (
			<div data-testid={testid}>
				<div className="flex items-center gap-2 rounded-sm px-1 py-1.5" data-testid={`${testid}-editor`}>
					<span className="shrink-0 font-ui text-xs text-foreground">{label}</span>
					<input
						type="text"
						value={value}
						onChange={(e) => setValue(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter") void save();
						}}
						placeholder="Paste key…"
						aria-label={`${label} key`}
						data-testid={`${testid}-input`}
						disabled={busy}
						autoFocus
						className="h-7 min-w-0 flex-1 rounded-sm border border-border bg-background px-1.5 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/60 focus:border-muted-foreground/50"
					/>
					<button
						type="button"
						onClick={() => void save()}
						disabled={busy || !value.trim()}
						data-testid={`${testid}-save`}
						className="shrink-0 text-xs text-foreground underline-offset-2 hover:underline disabled:text-muted-foreground/40 disabled:no-underline"
					>
						Save
					</button>
					<button
						type="button"
						onClick={onCancel}
						disabled={busy}
						data-testid={`${testid}-cancel`}
						className="shrink-0 text-xs text-muted-foreground/70 underline-offset-2 hover:text-foreground hover:underline"
					>
						Cancel
					</button>
					{status.present && status.source === "file" && onDelete && (
						<button
							type="button"
							onClick={() => void handleDelete()}
							disabled={busy}
							data-testid={`${testid}-delete`}
							className="shrink-0 text-xs text-muted-foreground/70 underline-offset-2 hover:text-error hover:underline"
						>
							Delete
						</button>
					)}
				</div>
				{error && (
					<p role="alert" data-testid={`${testid}-error`} className="px-1 text-xs text-error">
						{error}
					</p>
				)}
			</div>
		);
	}

	return (
		<div data-testid={testid} className={envOwned ? "opacity-40" : undefined}>
			<button
				type="button"
				aria-expanded={expanded}
				data-testid={`${testid}-row`}
				onClick={() => !envOwned && onToggle()}
				className={`flex w-full items-center justify-between gap-3 rounded-sm px-1 py-1.5 text-left ${
					envOwned ? "cursor-default" : "cursor-pointer transition-colors hover:bg-accent/50"
				}`}
			>
				<span className="font-ui text-xs text-foreground">{label}</span>
				<span className="flex items-center gap-2">
					{docsUrl && (
						<a
							href={docsUrl}
							target="_blank"
							rel="noreferrer"
							onClick={(e) => e.stopPropagation()}
							className="text-[10px] text-muted-foreground/60 underline-offset-2 hover:text-foreground hover:underline"
						>
							key ↗
						</a>
					)}
					<span data-testid={`${testid}-status`} className="font-mono text-[11px] text-muted-foreground">
						{keyStatusLine(status)}
					</span>
				</span>
			</button>
			{error && (
				<p role="alert" data-testid={`${testid}-error`} className="pl-6 text-xs text-error">
					{error}
				</p>
			)}
		</div>
	);
}

/** The Add-provider control — the table's last row, the app's shared
 *  dropdown look (portaled menu, the search + arrow-walk machine). */
function AddProviderRow({
	addable,
	onPick,
}: {
	addable: ProviderKeyInfo[];
	onPick: (p: ProviderKeyInfo) => void;
}) {
	const [open, setOpen] = useState(false);
	const anchorRef = useRef<HTMLDivElement>(null);
	const interactions = useInteractionLayers();

	useEffect(() => {
		if (!open) return;
		const onPointerDown = (e: PointerEvent) => {
			if (!interactions.isElementEligible(document.querySelector<HTMLElement>('[data-testid="add-provider-menu"]'))) return;
			const target = e.target as Node;
			if (anchorRef.current?.contains(target)) return;
			if (target instanceof Element && target.closest("[data-lh-menu]")) return;
			if (target instanceof Element && target.closest('[role="dialog"]')) setOpen(false);
		};
		document.addEventListener("pointerdown", onPointerDown);
		return () => document.removeEventListener("pointerdown", onPointerDown);
	}, [open, interactions]);

	return (
		<div ref={anchorRef} className="relative">
			<button
				type="button"
				aria-expanded={open}
				data-testid="add-provider"
				onClick={() => setOpen((v) => !v)}
				className="flex w-full items-center justify-between gap-3 rounded-sm px-1 py-1.5 text-left font-ui text-xs text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
			>
				<span>+ Add a provider</span>
				{addable.length > 0 && <span className="font-mono text-[11px]">{addable.length}</span>}
			</button>
			{open && (
				<MenuShell
					anchorRef={anchorRef}
					testid="add-provider-menu"
					onClose={() => { setOpen(false); return "closed"; }}
					preferredSide="down"
					menuClass="flex w-72 flex-col rounded-xl border border-border bg-card p-2 text-xs shadow-xl"
				>
					{/* Close on pick (owner, fix wave): a chosen provider ends
					    the dropdown — the paste row is the next step. */}
					<ProviderMenuList
						providers={addable}
						onPick={(p) => {
							setOpen(false);
							onPick(p);
						}}
					/>
				</MenuShell>
			)}
		</div>
	);
}

export function KeysSection({
	/** A deep-linked row to unfold on arrival (zero-keys wave): the
	 *  dictation error's click lands here on DEEPGRAM_API_KEY. Followed
	 *  while mounted too — the settings dialog's while-open retarget
	 *  pattern. undefined = nothing seeded. */
	initialRow,
}: {
	initialRow?: string;
}) {
	const [statuses, setStatuses] = useState<AuthKeyStatus[] | null>(null);
	const [providers, setProviders] = useState<ProviderKeyInfo[] | undefined>(undefined);
	const [loading, setLoading] = useState(true);
	/** The unfolded row (its id), null = all folded. Seeded by the
	 *  deep-link (initialRow) and re-followed when it retargets. */
	const [openRow, setOpenRow] = useState<string | null>(initialRow ?? null);
	/** The paste editor for a freshly chosen Add-provider target. */
	const [adding, setAdding] = useState<ProviderKeyInfo | null>(null);
	// Only previously opened providers are cached. Escape folds their editors
	// without destroying drafts; explicit Save/Cancel still discard them.
	const [addingEditors, setAddingEditors] = useState<ProviderKeyInfo[]>([]);
	const [addError, setAddError] = useState<string | null>(null);
	/** Multi-custom endpoints state + cached inert editors per endpoint key ("__new__" or endpoint id). */
	const [customRevision, setCustomRevision] = useState("");
	const [customProviders, setCustomProviders] = useState<CustomStatus[]>([]);
	const [openCustomKey, setOpenCustomKey] = useState<string | null>(null);
	const [mountedCustomKeys, setMountedCustomKeys] = useState<string[]>([]);
	const [refreshingCustomId, setRefreshingCustomId] = useState<string | null>(null);
	const [customRefreshError, setCustomRefreshError] = useState<{ id: string; error: string } | null>(null);
	const editorScopeRef = useRef<HTMLDivElement>(null);
	useInteractionLayer({
		kind: "view", rootRef: editorScopeRef,
		enabled: openRow !== null || adding !== null || openCustomKey !== null,
		onClose: () => {
			setOpenRow(null);
			setAdding(null);
			setOpenCustomKey(null);
			return "closed";
		},
	});
	const openCustomEditor = (key: string) => {
		setMountedCustomKeys((keys) => (keys.includes(key) ? keys : [...keys, key]));
		setOpenCustomKey(key);
	};
	const discardCustomEditor = (key?: string) => {
		setOpenCustomKey(null);
		if (key) setMountedCustomKeys((keys) => keys.filter((k) => k !== key));
		else setMountedCustomKeys([]);
	};
	const discardProviderEditor = (id: string) => {
		setAdding(null);
		setAddingEditors(editors => editors.filter(provider => provider.id !== id));
	};

	const [loadError, setLoadError] = useState<string | null>(null);
	const [refreshingProviders, setRefreshingProviders] = useState(false);
	const [addingBusy, setAddingBusy] = useState(false);
	const reloadGenRef = useRef(0);
	const reloadInFlightRef = useRef(0);
	const pendingReloadRecoveryRef = useRef(false);
	const invalidateReloads = () => {
		if (reloadInFlightRef.current > 0) pendingReloadRecoveryRef.current = true;
		++reloadGenRef.current;
	};
	const recoverReloadIfNeeded = () => {
		if (pendingReloadRecoveryRef.current) {
			pendingReloadRecoveryRef.current = false;
			void reload();
		}
	};

	const handleRefreshProviders = async () => {
		if (refreshingProviders) return;
		++reloadGenRef.current;
		setRefreshingProviders(true);
		try {
			const antigravityRefresh = fetch("/api/antigravity", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-learnharness-antigravity": "1",
				},
				body: JSON.stringify({ action: "refresh" }),
			}).catch(() => null);

			await Promise.allSettled([
				reload(),
				antigravityRefresh,
			]);

			notifySettingsSaved("keys");
			notifySettingsSaved("models");
		} finally {
			setRefreshingProviders(false);
		}
	};

	const reload = async () => {
		pendingReloadRecoveryRef.current = false;
		reloadInFlightRef.current += 1;
		try {
			const gen = ++reloadGenRef.current;
			let keysFailed = false;
			let keysErrMessage: string | null = null;
			let nextStatuses: AuthKeyStatus[] | undefined;
			let nextProviders: ProviderKeyInfo[] | undefined;
			try {
				const res = await fetch("/api/keys");
				if (!res.ok) {
					const body = (await res.json().catch(() => ({}))) as { error?: string };
					throw new Error(body.error ?? `Failed to load keys (${res.status})`);
				}
				const body = (await res.json()) as KeysResponse;
				if (gen !== reloadGenRef.current) return;
				nextStatuses = body.keys ?? [];
				if (body.providers) nextProviders = body.providers;
			} catch (err: unknown) {
				if (gen !== reloadGenRef.current) return;
				keysFailed = true;
				keysErrMessage = err instanceof Error ? err.message : "Failed to load keys.";
			} finally {
				if (gen === reloadGenRef.current) {
					setLoading(false);
				}
			}

			if (gen !== reloadGenRef.current) return;

			let customFailed = false;
			let customErrMessage: string | null = null;
			let nextCustom: Awaited<ReturnType<typeof readCustomStatuses>> | undefined;
			try {
				const next = await readCustomStatuses();
				if (gen !== reloadGenRef.current) return;
				nextCustom = next;
			} catch (err: unknown) {
				if (gen !== reloadGenRef.current) return;
				customFailed = true;
				customErrMessage = err instanceof Error ? err.message : "Failed to load custom configuration.";
			}

			if (gen !== reloadGenRef.current) return;

			if (nextStatuses !== undefined) {
				setStatuses(nextStatuses);
			} else if (keysFailed) {
				setStatuses((prev) => prev ?? []);
			}
			if (nextProviders !== undefined) {
				setProviders(nextProviders);
			} else if (keysFailed) {
				setProviders((prev) => prev ?? []);
			}

			if (nextCustom) {
				setCustomRevision(nextCustom.revision);
				setCustomProviders(nextCustom.providers);
			}

			if (keysFailed || customFailed) {
				setLoadError([keysErrMessage, customErrMessage].filter(Boolean).join(" · "));
			} else {
				setLoadError(null);
			}
		} finally {
			reloadInFlightRef.current = Math.max(0, reloadInFlightRef.current - 1);
		}
	};

	useEffect(() => {
		void reload();
	}, []);

	// The deep-link follow: a retarget while the section is open (the
	// same while-open pattern the dialog's section nav uses) unfolds the
	// named row; a fresh mount seeds it via the useState initializer.
	useEffect(() => {
		if (initialRow !== undefined) setOpenRow(initialRow);
	}, [initialRow]);

	async function saveKey(id: string, value: string): Promise<string | null> {
		invalidateReloads();
		const res = await fetch(`/api/keys/${id}`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ value }),
		}).catch(() => null);
		if (!res) {
			recoverReloadIfNeeded();
			return "Could not confirm save. Check your connection and try again.";
		}
		if (!res.ok) {
			recoverReloadIfNeeded();
			const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
			return typeof body?.error === "string" ? body.error : `Save failed (${res.status})`;
		}
		await reload();
		// The cross-surface keys signal (zero-keys wave): the zero-keys pill,
		// the setup dialog's stage advance, and any other keys reader hear
		// that a key landed — deletions included (see deleteKey below).
		notifySettingsSaved("keys");
		return null;
	}

	async function deleteKey(id: string): Promise<string | null> {
		invalidateReloads();
		const res = await fetch(`/api/keys/${id}`, { method: "DELETE" }).catch(() => null);
		if (!res) {
			recoverReloadIfNeeded();
			return "Could not confirm deletion. Check your connection and try again.";
		}
		if (!res.ok) {
			recoverReloadIfNeeded();
			const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
			return typeof body?.error === "string" ? body.error : `Delete failed (${res.status})`;
		}
		await reload();
		notifySettingsSaved("keys");
		return null;
	}

	/** Forget one custom endpoint (config + key server-side). */
	async function disconnectCustom(id: string, revision: string): Promise<string | null> {
		invalidateReloads();
		const res = await fetch("/api/custom-provider", {
			method: "DELETE",
			headers: { "content-type": "application/json", "if-match": revision },
			body: JSON.stringify({ id }),
		}).catch(() => null);
		if (!res?.ok) {
			recoverReloadIfNeeded();
			return res ? ((await res.json().catch(() => ({}))).error ?? "Disconnect failed.") : "Disconnect failed. Check your connection.";
		}
		discardCustomEditor(id);
		await reload();
		notifySettingsSaved("keys");
		return null;
	}

	/** 1-click model refresh on a configured endpoint without re-entering credentials. */
	async function refreshCustomEndpoint(status: CustomStatus): Promise<void> {
		if (refreshingCustomId) return;
		invalidateReloads();
		setCustomRefreshError(null);

		if (status.authMode === "apiKey" && (status.keyReuseRequired || !status.keyPresent)) {
			recoverReloadIfNeeded();
			openCustomEditor(status.id);
			setCustomRefreshError({
				id: status.id,
				error: !status.keyPresent
					? "API key is missing. Please enter your API key to refresh models."
					: "Key reuse confirmation required. Check 'Allow reuse of the effective existing key' or enter a new API key to refresh models.",
			});
			return;
		}

		setRefreshingCustomId(status.id);
		const res = await fetch("/api/custom-provider", {
			method: "POST",
			headers: { "content-type": "application/json", "if-match": customRevision || status.revision },
			body: JSON.stringify({
				id: status.id,
				label: status.label,
				baseUrl: status.baseUrl,
				authMode: status.authMode,
				manualModels: status.manualModels,
			}),
		}).catch(() => null);
		setRefreshingCustomId(null);
		if (!res || !res.ok) {
			recoverReloadIfNeeded();
			const b = (await res?.json().catch(() => ({}))) as { error?: string } | undefined;
			const errorMsg = res ? (b?.error ?? `Refresh failed (${res.status})`) : "Refresh failed. Check your connection.";
			setCustomRefreshError({
				id: status.id,
				error: errorMsg,
			});
			if (res?.status === 400) {
				openCustomEditor(status.id);
			}
			return;
		}
		await reload();
		notifySettingsSaved("keys");
	}

	if (loading || statuses === null) {
		return <p className="px-6 py-5 text-xs text-muted-foreground/70">Loading keys…</p>;
	}

	const { providerRows, toolRows, unknownRows, addable } = classifyKeys(statuses, providers);

	async function saveNewProvider(p: ProviderKeyInfo, value: string) {
		if (addingBusy) return;
		setAddingBusy(true);
		try {
			const err = await saveKey(p.envVar, value);
			if (err) setAddError(err);
			else {
				discardProviderEditor(p.id);
				setAddError(null);
			}
		} finally {
			setAddingBusy(false);
		}
	}

	return (
		<div ref={editorScopeRef} className="contents">
			<div className="flex items-center justify-between pb-1" data-testid="providers-toolbar">
				<span className="font-ui text-xs text-muted-foreground">Manage your API keys and custom endpoints</span>
				<button
					type="button"
					data-testid="refresh-providers"
					disabled={refreshingProviders}
					onClick={() => void handleRefreshProviders()}
					className="shrink-0 rounded-sm border border-border bg-background px-2.5 py-1 font-ui text-xs text-foreground transition-colors hover:border-muted-foreground/50 disabled:cursor-not-allowed disabled:opacity-40"
				>
					{refreshingProviders ? "Refreshing…" : "Refresh providers"}
				</button>
			</div>
			{loadError && (
				<div
					role="alert"
					data-testid="keys-load-error"
					className="flex items-center justify-between gap-3 rounded-sm border border-error/40 bg-error/10 px-3 py-2 text-xs text-error"
				>
					<span>{loadError}</span>
					<button
						type="button"
						data-testid="keys-load-retry"
						onClick={() => void reload()}
						className="underline hover:text-foreground"
					>
						Retry
					</button>
				</div>
			)}
			<SettingsGroup label="Model API keys" testid="group-provider-keys">
				{providerRows.map((status) => (
					<KeyTableRow
						key={status.id}
						label={providerKeyLabel(status.id, providers) ?? status.info?.label ?? status.id}
						docsUrl={status.info?.docsUrl}
						status={status}
						expanded={openRow === status.id}
						onToggle={() => setOpenRow(openRow === status.id ? null : status.id)}
						onSave={async (v) => {
							const err = await saveKey(status.id, v);
							if (!err) setOpenRow(null); // fold on success — rest state
							return err;
						}}
						onCancel={() => setOpenRow(null)}
						onDelete={async () => {
							const err = await deleteKey(status.id);
							if (!err) setOpenRow(null);
							return err;
						}}
						testid={`key-${status.id.toLowerCase()}`}
					/>
				))}
				{customProviders.map((cp) => (
					<div key={cp.id}>
						<CustomEndpointRow
							status={cp}
							expanded={openCustomKey === cp.id}
							refreshing={refreshingCustomId === cp.id}
							refreshError={customRefreshError?.id === cp.id ? customRefreshError.error : null}
							onToggle={() => {
								if (openCustomKey === cp.id) setOpenCustomKey(null);
								else openCustomEditor(cp.id);
							}}
							onRefresh={() => void refreshCustomEndpoint(cp)}
						/>
						{mountedCustomKeys.includes(cp.id) && (
							<div hidden={openCustomKey !== cp.id} inert={openCustomKey !== cp.id} style={{ display: openCustomKey === cp.id ? undefined : "none" }}>
								<CustomEndpointEditor
									active={openCustomKey === cp.id}
									status={cp}
									revision0={customRevision || cp.revision}
									onMutationStart={invalidateReloads}
									onMutationFailed={recoverReloadIfNeeded}
									onReload={async () => { await reload(); discardCustomEditor(cp.id); }}
									onSaved={async () => {
										discardCustomEditor(cp.id);
										await reload();
										notifySettingsSaved("keys");
									}}
									onPinsSaved={async () => {
										await reload();
										notifySettingsSaved("keys");
									}}
									onDelete={(rev) => disconnectCustom(cp.id, rev)}
									onCancel={() => discardCustomEditor(cp.id)}
								/>
							</div>
						)}
					</div>
				))}
				{mountedCustomKeys.includes("__new__") && (
					<div hidden={openCustomKey !== "__new__"} inert={openCustomKey !== "__new__"} style={{ display: openCustomKey === "__new__" ? undefined : "none" }}>
						<CustomEndpointEditor
							active={openCustomKey === "__new__"}
							revision0={customRevision}
							onMutationStart={invalidateReloads}
							onMutationFailed={recoverReloadIfNeeded}
							onReload={async () => { await reload(); discardCustomEditor("__new__"); }}
							onSaved={async () => {
								discardCustomEditor("__new__");
								await reload();
								notifySettingsSaved("keys");
							}}
							onPinsSaved={async () => {
								await reload();
								notifySettingsSaved("keys");
							}}
							onCancel={() => discardCustomEditor("__new__")}
						/>
					</div>
				)}
				{providers !== undefined && (
					<AddProviderRow
						addable={[...addable, CUSTOM_PROVIDER_INFO]}
						onPick={(p) => {
							setAddError(null);
							if (p.id === CUSTOM_PROVIDER.id) {
								setAdding(null);
								openCustomEditor("__new__");
							} else {
								setOpenCustomKey(null);
								setAddingEditors(editors => editors.some(provider => provider.id === p.id) ? editors : [...editors, p]);
								setAdding(p);
							}
						}}
					/>
				)}
				{addingEditors.map(provider => (
					<div key={provider.id} hidden={adding?.id !== provider.id} inert={adding?.id !== provider.id}
						style={{ display: adding?.id === provider.id ? undefined : "none" }}
						className="flex items-center gap-2 rounded-sm px-1 py-1.5" data-testid={`key-${provider.id}-editor`}>
						<span className="shrink-0 font-ui text-xs text-foreground">{provider.label}</span>
						<AddProviderEditor provider={provider} active={adding?.id === provider.id} onSave={(v) => void saveNewProvider(provider, v)} onCancel={() => discardProviderEditor(provider.id)} error={addError} />
					</div>
				))}
				{unknownRows.length > 0 && <div data-testid="group-unknown-keys">
					{unknownRows.map((status) => <div key={status.id} data-testid={`unknown-${status.id}`} className="flex items-center justify-between gap-3 px-1 py-1.5 opacity-40">
						<span className="font-mono text-xs text-foreground">{status.id}</span>
						<span className="font-mono text-[11px] text-muted-foreground">{status.masked}</span>
					</div>)}
				</div>}
			</SettingsGroup>

			<SettingsGroup label="Subscriptions" testid="group-subscriptions">
				<SubscriptionConnections />
				<AntigravityConnection />
			</SettingsGroup>

			<SettingsGroup label="External CLI" testid="group-external-cli">
				<ClaudeCodeInstallationStatus />
			</SettingsGroup>

			{(["Dictation", "Search"] as const).map((label) => <SettingsGroup key={label} label={label} testid={label === "Dictation" ? "group-dictation" : "group-search"}>
				{toolRows.filter((status) => label === "Dictation" ? status.id === "DEEPGRAM_API_KEY" : status.id !== "DEEPGRAM_API_KEY").map((status) => (
					<KeyTableRow
						key={status.id}
						label={status.info?.label ?? status.id}
						docsUrl={status.info?.docsUrl}
						status={status}
						expanded={openRow === status.id}
						onToggle={() => setOpenRow(openRow === status.id ? null : status.id)}
						onSave={async (v) => {
							const err = await saveKey(status.id, v);
							if (!err) setOpenRow(null);
							return err;
						}}
						onCancel={() => setOpenRow(null)}
						onDelete={async () => {
							const err = await deleteKey(status.id);
							if (!err) setOpenRow(null);
							return err;
						}}
						testid={`key-${status.id.toLowerCase()}`}
					/>
				))}
				{label === "Dictation" && <>
					<DictationLanguageSetting />
					<p data-testid="dictation-setup-hint" className="px-1 text-[11px] leading-relaxed text-muted-foreground/70">
						Create a <a
							href="https://console.deepgram.com/"
							target="_blank"
							rel="noreferrer"
							className="underline underline-offset-2 hover:text-foreground"
						>Deepgram API key</a> with the Member role or higher, then add it above.
					</p>
				</>}
			</SettingsGroup>)}

		</div>
	);
}

/** The paste field for a provider chosen in the Add dropdown — rendered
 *  beneath the Add row until saved or cancelled. */
function AddProviderEditor({
	provider,
	active,
	onSave,
	onCancel,
	error,
}: {
	provider: ProviderKeyInfo;
	active: boolean;
	onSave: (value: string) => Promise<void> | void;
	onCancel: () => void;
	error: string | null;
}) {
	const [value, setValue] = useState("");
	const [busy, setBusy] = useState(false);
	const inputRef = useRef<HTMLInputElement>(null);
	const interactions = useInteractionLayers();
	useEffect(() => {
		if (active && isInteractionScopeEligible(inputRef.current, interactions)) inputRef.current?.focus();
	}, [active, interactions]);

	async function handleSave() {
		if (!value.trim() || busy) return;
		setBusy(true);
		try {
			await onSave(value);
		} finally {
			setBusy(false);
		}
	}

	return (
		<>
			<input
				ref={inputRef}
				type="text"
				value={value}
				onChange={(e) => setValue(e.target.value)}
				onKeyDown={(e) => {
					if (e.key === "Enter" && value.trim()) void handleSave();
				}}
				placeholder="Paste key…"
				aria-label={`${provider.label} key`}
				data-testid={`key-${provider.id}-input`}
				disabled={busy}
				autoFocus={active}
				className="h-7 min-w-0 flex-1 rounded-sm border border-border bg-background px-1.5 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/60 focus:border-muted-foreground/50 disabled:opacity-40"
			/>
			<button
				type="button"
				onClick={() => void handleSave()}
				disabled={busy || !value.trim()}
				data-testid={`key-${provider.id}-save`}
				className="shrink-0 text-xs text-foreground underline-offset-2 hover:underline disabled:text-muted-foreground/40 disabled:no-underline"
			>
				{busy ? "Saving…" : "Save"}
			</button>
			<button
				type="button"
				onClick={onCancel}
				disabled={busy}
				data-testid={`key-${provider.id}-cancel`}
				className="shrink-0 text-xs text-muted-foreground/70 underline-offset-2 hover:text-foreground hover:underline disabled:opacity-40"
			>
				Cancel
			</button>
			{error && (
				<p role="alert" className="w-full pl-0 text-xs text-error" data-testid={`key-${provider.id}-error`}>
					{error}
				</p>
			)}
		</>
	);
}

/** One donor editor for first setup and Settings; setup omits offline pin and
 * disconnect controls, while authentication/revisions/manual IDs stay identical. */
export function CustomEndpointSetup({ onSaved }: { onSaved: () => void | Promise<void> }) {
	const [revision, setRevision] = useState("");
	const [loaded, setLoaded] = useState(false);
	const [status, setStatus] = useState<CustomStatus | undefined>(undefined);
	const [error, setError] = useState(false);
	async function reload() {
		try {
			const res = await readCustomStatuses();
			setRevision(res.revision);
			setStatus(res.providers[0]);
			setLoaded(true);
			setError(false);
		} catch {
			setError(true);
		}
	}
	useEffect(() => { void reload(); }, []);
	if (!loaded || error) return <div className="text-xs">{error ? "Unable to load custom configuration." : "Loading custom configuration…"}{error && <button onClick={() => void reload()}>Retry</button>}</div>;
	return <CustomEndpointEditor key={`${status?.id ?? "__new__"}:${revision}`} setup status={status} revision0={revision} onSaved={onSaved} onPinsSaved={reload} onReload={reload} onCancel={reload} />;
}

/** One configured custom endpoint's status row (clicking re-opens editor; 1-click Refresh re-probes /models). */
function CustomEndpointRow({
	status,
	expanded,
	refreshing = false,
	refreshError = null,
	onToggle,
	onRefresh,
}: {
	status: CustomStatus;
	expanded: boolean;
	refreshing?: boolean;
	refreshError?: string | null;
	onToggle: () => void;
	onRefresh: () => void;
}) {
	const count = status.models.length;
	const line = `${status.baseUrl} · ${count} model${count === 1 ? "" : "s"} · ${status.authMode === "keyless" ? "keyless" : status.keyPresent ? "API key" : "API key missing"}`;
	return (
		<div data-testid="custom-endpoint-row" data-custom-id={status.id} className="space-y-1">
			<div className="flex items-center gap-2 rounded-sm px-1 py-1.5 transition-colors hover:bg-accent/50">
				<button
					type="button"
					data-testid="custom-endpoint-row-btn"
					aria-expanded={expanded}
					onClick={onToggle}
					className="flex min-w-0 flex-1 items-center justify-between gap-3 text-left cursor-pointer"
				>
					<span className="truncate font-ui text-xs text-foreground">{status.label}</span>
					<span data-testid="custom-endpoint-status" className="max-w-[60%] truncate font-mono text-[11px] text-muted-foreground">
						{line}
					</span>
				</button>
				<button
					type="button"
					onClick={onRefresh}
					disabled={refreshing}
					data-testid={`custom-refresh-${status.id}`}
					title="Refresh models from endpoint"
					className="shrink-0 rounded-sm border border-border bg-background px-1.5 py-0.5 font-ui text-[11px] text-foreground transition-colors hover:border-muted-foreground/50 disabled:cursor-not-allowed disabled:opacity-40"
				>
					{refreshing ? "Refreshing…" : "Refresh"}
				</button>
			</div>
			{refreshError && (
				<p role="alert" data-testid={`custom-refresh-error-${status.id}`} className="px-1 text-xs text-error">
					{refreshError}
				</p>
			)}
		</div>
	);
}

/** A pin row's raw input state — "" means "no pin": the endpoint's own value,
 *  then the compiled default, decides. `reasoning` is tri-state. */
interface PinDraft {
	context: string;
	maxTokens: string;
	reasoning: "" | "on" | "off";
}

const pinDraft = (pin: CustomModelOverride | undefined): PinDraft => ({
	context: pin?.context === undefined ? "" : String(pin.context),
	maxTokens: pin?.maxTokens === undefined ? "" : String(pin.maxTokens),
	reasoning: pin?.reasoning === undefined ? "" : pin.reasoning ? "on" : "off",
});

/** One draft row per discovered model, seeded from the stored pins. */
function draftsFor(
	models: readonly CustomModel[],
	overrides: Record<string, CustomModelOverride>,
): Record<string, PinDraft> {
	return Object.fromEntries(models.map((m) => [m.id, pinDraft(overrides[m.id])]));
}

/** Drafts → the PATCH payload (replace-whole): a blank field sends nothing and
 *  a fully blank model is absent — which IS the un-pin. */
function pinsPayload(drafts: Record<string, PinDraft>): Record<string, CustomModelOverride> {
	const out: Record<string, CustomModelOverride> = {};
	for (const [id, d] of Object.entries(drafts)) {
		const pin: CustomModelOverride = {};
		if (d.context.trim()) pin.context = Number(d.context);
		if (d.maxTokens.trim()) pin.maxTokens = Number(d.maxTokens);
		if (d.reasoning !== "") pin.reasoning = d.reasoning === "on";
		if (Object.keys(pin).length) Object.defineProperty(out, id, { value: pin, enumerable: true });
	}
	return out;
}

/** testids must survive ids carrying slashes, colons, dots. */
const pinTestid = (prefix: string, id: string) => `${prefix}-${id.replace(/[^a-z0-9-]/gi, "_")}`;

/** The custom endpoint's connect editor: Name + base URL + key → POST /api/custom-provider
 *  (validate + discover + register), and the per-model limits form → PATCH (pins,
 *  no probe, so it works with the local server switched off). Image capability is
 *  detected automatically. */
export function CustomEndpointEditor({
	setup = false,
	active = true,
	status,
	revision0,
	onMutationStart,
	onMutationFailed,
	onReload,
	onSaved,
	onPinsSaved,
	onCancel,
	onDelete,
}: {
	setup?: boolean;
	active?: boolean;
	status?: CustomStatus;
	revision0: string;
	onMutationStart?: () => void;
	onMutationFailed?: () => void;
	onReload: () => void | Promise<void>;
	onSaved: () => void | Promise<void>;
	/** Pins saved — the editor stays open (a form, not a connect). */
	onPinsSaved: () => void | Promise<void>;
	onCancel: () => void;
	onDelete?: (revision: string) => Promise<string | null>;
}) {
	const providerId = status?.id;
	const baseUrl0 = status?.baseUrl ?? "";
	const models = status?.models ?? [];
	const overrides = status?.overrides ?? {};
	const manualModels0 = status?.manualModels ?? [];
	const labelInputRef = useRef<HTMLInputElement>(null);
	const interactions = useOptionalInteractionLayers();
	useEffect(() => {
		if (active && isInteractionScopeEligible(labelInputRef.current, interactions)) labelInputRef.current?.focus();
	}, [active, interactions]);
	const [revision, setRevision] = useState(revision0);
	const [label, setLabel] = useState(status?.label ?? CUSTOM_PROVIDER.label);
	const [authMode, setAuthMode] = useState<"keyless" | "apiKey">(status?.authMode ?? "keyless");
	const [keySource, setKeySource] = useState<"env" | "file" | "none">(status?.keySource ?? "none");
	const [keyPresent, setKeyPresent] = useState(status?.keyPresent ?? false);
	const [keyReuseRequired, setKeyReuseRequired] = useState(status?.keyReuseRequired ?? false);
	const [authLoading, setAuthLoading] = useState(false);
	const [reuseKey, setReuseKey] = useState(false);
	useEffect(() => {
		if (authMode !== "apiKey" || status?.authMode === "apiKey") return;
		let cancelled = false;
		setAuthLoading(true);
		readCustomStatuses(true).then(({ providers }) => {
			if (cancelled) return;
			const current = providerId ? providers.find((p) => p.id === providerId) : undefined;
			setKeySource(current?.keySource ?? "none");
			setKeyPresent(current?.keyPresent ?? false);
			setKeyReuseRequired(current?.keyReuseRequired ?? false);
			if (current?.keySource === "env") setKey("");
		}).catch(() => { if (!cancelled) setError("Unable to inspect effective key. Reload configuration and retry."); })
			.finally(() => { if (!cancelled) setAuthLoading(false); });
		return () => { cancelled = true; };
	}, [authMode, providerId, status?.authMode]);
	const [baseUrl, setBaseUrl] = useState(baseUrl0);
	const [key, setKey] = useState("");
	const [keyTouched, setKeyTouched] = useState(false);
	const [manualModels, setManualModels] = useState(manualModels0.join(", "));
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// The limits form: edited drafts over the stored pins, plus the last saved
	// payload as the dirty baseline (the server's echo is what gets stored).
	const [drafts, setDrafts] = useState<Record<string, PinDraft>>(() => draftsFor(models, overrides));
	const [baseline, setBaseline] = useState(() => JSON.stringify(pinsPayload(draftsFor(models, overrides))));
	const [pinsEdited, setPinsEdited] = useState(false);
	const [syncedForm, setSyncedForm] = useState(() => ({
		label: status?.label ?? CUSTOM_PROVIDER.label,
		baseUrl: baseUrl0,
		authMode: status?.authMode ?? "keyless" as "keyless" | "apiKey",
		manualModels: manualModels0.join(", "),
	}));
	const [pinsBusy, setPinsBusy] = useState(false);
	const [pinsError, setPinsError] = useState<string | null>(null);
	const changedTarget = normalizeBaseUrl(baseUrl) !== normalizeBaseUrl(baseUrl0);
	const hasOwnKey = Boolean(key.trim()) && keySource !== "env";
	const canReuseKey = keyPresent && (!(changedTarget || keyReuseRequired) || reuseKey);
	const canConnect = Boolean(baseUrl.trim() && label.trim()) && (authMode === "keyless" || (!authLoading && (hasOwnKey || canReuseKey)));

	const draftOf = (m: CustomModel): PinDraft => drafts[m.id] ?? pinDraft(overrides[m.id]);
	const setDraft = (m: CustomModel, patch: Partial<PinDraft>) => {
		setPinsEdited(true);
		setDrafts((prev) => ({ ...prev, [m.id]: { ...draftOf(m), ...patch } }));
	};
	const current = Object.fromEntries(models.map((m) => [m.id, draftOf(m)])) as Record<string, PinDraft>;
	const dirty = JSON.stringify(pinsPayload(current)) !== baseline;
	const formDirty =
		label !== syncedForm.label ||
		baseUrl !== syncedForm.baseUrl ||
		authMode !== syncedForm.authMode ||
		manualModels !== syncedForm.manualModels ||
		(keyTouched && Boolean(key.trim()));
	const hasUnsavedChanges = (pinsEdited && dirty) || formDirty;

	const lastSeenRevision0Ref = useRef(revision0);
	useEffect(() => {
		if (!revision0 || revision0 === lastSeenRevision0Ref.current) return;
		lastSeenRevision0Ref.current = revision0;
		if (!revision) {
			setRevision(revision0);
		} else if (!hasUnsavedChanges && revision0 !== revision) {
			const nextLabel = status?.label ?? CUSTOM_PROVIDER.label;
			const nextAuthMode: "keyless" | "apiKey" = status?.authMode ?? "keyless";
			const nextManualModels = manualModels0.join(", ");
			setRevision(revision0);
			setLabel(nextLabel);
			setBaseUrl(baseUrl0);
			setAuthMode(nextAuthMode);
			setManualModels(nextManualModels);
			setSyncedForm({
				label: nextLabel,
				baseUrl: baseUrl0,
				authMode: nextAuthMode,
				manualModels: nextManualModels,
			});
			const nextDrafts = draftsFor(models, overrides);
			setDrafts(nextDrafts);
			setBaseline(JSON.stringify(pinsPayload(nextDrafts)));
			setPinsEdited(false);
		}
	}, [revision0, revision, hasUnsavedChanges, models, overrides, status?.label, status?.authMode, baseUrl0, manualModels0]);

	async function savePins() {
		if (pinsBusy || busy || !dirty) return;
		onMutationStart?.();
		setPinsBusy(true);
		setPinsError(null);
		const res = await fetch("/api/custom-provider", {
			method: "PATCH",
			headers: { "content-type": "application/json", "if-match": revision },
			body: JSON.stringify({ ...(providerId ? { id: providerId } : {}), overrides: pinsPayload(current) }),
		}).catch(() => null);
		if (!res || !res.ok) {
			onMutationFailed?.();
			const b = (await res?.json().catch(() => ({}))) as { error?: string } | undefined;
			setPinsError(res ? (b?.error ?? `Save failed (${res.status})`) : "Save failed. Check your connection.");
			setPinsBusy(false);
			return;
		}
		setRevision(res.headers.get("etag") ?? revision);
		// The server's stored map is the truth — echo it back.
		const body = (await res.json().catch(() => null)) as { overrides?: Record<string, CustomModelOverride> } | null;
		const next = draftsFor(models, body?.overrides ?? pinsPayload(current));
		setDrafts(next);
		setBaseline(JSON.stringify(pinsPayload(next)));
		setPinsEdited(false);
		await onPinsSaved();
		setPinsBusy(false);
	}

	async function save(keepOpen = false) {
		if (busy || pinsBusy || !canConnect) return;
		onMutationStart?.();
		setBusy(true);
		setError(null);
		const res = await fetch("/api/custom-provider", {
			method: "POST",
			headers: { "content-type": "application/json", "if-match": revision },
			body: JSON.stringify({
				...(providerId ? { id: providerId } : {}),
				label,
				baseUrl,
				authMode,
				reuseKey,
				manualModels,
				...(authMode === "apiKey" && keyTouched && key.trim() && keySource !== "env" ? { key } : {}),
			}),
		}).catch(() => null);
		if (!res || !res.ok) {
			onMutationFailed?.();
			const b = (await res?.json().catch(() => ({}))) as { error?: string } | undefined;
			setError(res ? (b?.error ?? `Connect failed (${res.status})`) : "Connect failed. Check your connection.");
			setBusy(false);
			return;
		}
		const nextRevision = res.headers.get("etag");
		if (nextRevision) setRevision(nextRevision);
		setSyncedForm({ label, baseUrl, authMode, manualModels });
		setKeyTouched(false);
		if (keepOpen) await onPinsSaved();
		else await onSaved();
		setBusy(false);
	}

	return (
		<div data-testid="custom-endpoint-editor" className="flex flex-col gap-2 rounded-sm px-1 py-1.5">
			<div className="flex items-center gap-2">
				<input
					ref={labelInputRef}
					type="text"
					value={label}
					onChange={(e) => setLabel(e.target.value)}
					placeholder="Name, e.g. LM Studio"
					aria-label="Custom endpoint name"
					data-testid="custom-label-input"
					disabled={busy}
					autoFocus={active}
					className="h-7 w-40 shrink-0 rounded-sm border border-border bg-background px-1.5 font-ui text-xs text-foreground outline-none placeholder:text-muted-foreground/60 focus:border-muted-foreground/50"
				/>
				<input
					type="text"
					value={baseUrl}
					onChange={(e) => setBaseUrl(e.target.value)}
					placeholder="Base URL, e.g. http://localhost:11434/v1"
					aria-label="Custom endpoint base URL"
					data-testid="custom-baseurl-input"
					disabled={busy}
					className="h-7 min-w-0 flex-1 rounded-sm border border-border bg-background px-1.5 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/60 focus:border-muted-foreground/50"
				/>
			</div>
			<input
				type="text"
				value={manualModels}
				onChange={(e) => setManualModels(e.target.value)}
				placeholder="Model IDs, comma-separated — optional, needed when the endpoint has no /models list"
				aria-label="Custom endpoint model IDs"
				data-testid="custom-models-input"
				disabled={busy}
				className="h-7 min-w-0 rounded-sm border border-border bg-background px-1.5 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/60 focus:border-muted-foreground/50"
			/>
			<label className="flex items-center gap-2 text-xs">Authentication
				<select aria-label="Custom endpoint authentication" data-testid="custom-auth-mode" value={authMode} disabled={busy || pinsBusy} onChange={(e) => { setAuthMode(e.target.value as "keyless" | "apiKey"); setReuseKey(false); }}>
					<option value="keyless">Keyless</option><option value="apiKey">API key</option>
				</select>
			</label>
			{authMode === "apiKey" && keySource === "env" && <p className="text-[11px] text-muted-foreground" data-testid="custom-env-owned">Environment supplies the effective key. Change the environment to replace it.</p>}
			{authMode === "apiKey" && keyPresent && (changedTarget || keyReuseRequired) && <label className="text-[11px]"><input type="checkbox" data-testid="custom-reuse-key" checked={reuseKey} onChange={(e) => setReuseKey(e.target.checked)} /> Allow reuse of the effective existing key for this URL</label>}
			<div className="flex items-center gap-2">
				{authMode === "apiKey" && <input
					type="password"
					value={key}
					onChange={(e) => {
						setKey(e.target.value);
						setKeyTouched(true);
					}}
					placeholder={keyPresent ? "Leave blank to keep effective key" : "API key"}
					aria-label="Custom endpoint API key"
					data-testid="custom-key-input"
					disabled={busy || pinsBusy || keySource === "env"}
					className="h-7 min-w-0 flex-1 rounded-sm border border-border bg-background px-1.5 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/60 focus:border-muted-foreground/50"
				/>}
				<button
					type="button"
					onClick={() => void save(false)}
					disabled={busy || pinsBusy || !canConnect}
					data-testid="custom-save"
					className="shrink-0 text-xs text-foreground underline-offset-2 hover:underline disabled:text-muted-foreground/40 disabled:no-underline"
				>
					{busy ? "Connecting…" : "Connect"}
				</button>
				{!setup && baseUrl0.trim() && (
					<button
						type="button"
						onClick={() => void save(true)}
						disabled={busy || pinsBusy || !canConnect}
						data-testid="custom-refresh"
						className="shrink-0 text-xs text-foreground underline-offset-2 hover:underline disabled:text-muted-foreground/40 disabled:no-underline"
					>
						Refresh models
					</button>
				)}
				<button
					type="button"
					onClick={onCancel}
					disabled={busy}
					data-testid="custom-cancel"
					className="shrink-0 text-xs text-muted-foreground/70 underline-offset-2 hover:text-foreground hover:underline"
				>
					Cancel
				</button>
				{/* Disconnect rides beside Connect, exactly the stored-key rows' Delete:
				    quiet text, one click, no confirm — and only once there IS an
				    endpoint (a fresh add has nothing to delete). */}
				{onDelete && baseUrl0.trim() && (
					<button
						type="button"
						onClick={async () => { setBusy(true); const err = await onDelete(revision); if (err) setError(err); setBusy(false); }}
						disabled={busy || pinsBusy}
						data-testid="custom-delete"
						className="shrink-0 text-xs text-muted-foreground/70 underline-offset-2 hover:text-error hover:underline"
					>
						Disconnect
					</button>
				)}
			</div>
			{!setup && models.length > 0 && (
				<div className="flex flex-col gap-1" data-testid="custom-pins">
					<div className="flex max-h-56 flex-col gap-1 overflow-y-auto pr-1">
						{models.map((m) => {
							const d = draftOf(m);
							return (
								<div key={m.id} className="flex items-center gap-2" data-testid={pinTestid("custom-pin-row", m.id)}>
									<span className="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground" title={m.id}>
										{m.id}
										<span className="block text-[10px] text-muted-foreground">Context: {d.context.trim() ? "user pin" : m.context ? `reported ${m.context}` : `fallback ${CUSTOM_MODEL_DEFAULT_CONTEXT_WINDOW}`} · Output: {d.maxTokens.trim() ? "user pin" : m.maxTokens ? `reported ${m.maxTokens}` : `fallback ${CUSTOM_MODEL_DEFAULT_MAX_TOKENS}`}</span>
									</span>
									<input
										type="text"
										inputMode="numeric"
										value={d.context}
										onChange={(e) => setDraft(m, { context: e.target.value })}
										placeholder={String(m.context ?? CUSTOM_MODEL_DEFAULT_CONTEXT_WINDOW)}
										aria-label={`${m.id} context window in tokens`}
										data-testid={pinTestid("custom-pin-context", m.id)}
										disabled={pinsBusy}
										className="h-7 w-20 shrink-0 rounded-sm border border-border bg-background px-1.5 text-right font-mono text-[11px] text-foreground outline-none placeholder:text-muted-foreground/60 focus:border-muted-foreground/50"
									/>
									<input
										type="text"
										inputMode="numeric"
										value={d.maxTokens}
										onChange={(e) => setDraft(m, { maxTokens: e.target.value })}
										placeholder={String(m.maxTokens ?? CUSTOM_MODEL_DEFAULT_MAX_TOKENS)}
										aria-label={`${m.id} max output tokens`}
										data-testid={pinTestid("custom-pin-maxtokens", m.id)}
										disabled={pinsBusy}
										className="h-7 w-20 shrink-0 rounded-sm border border-border bg-background px-1.5 text-right font-mono text-[11px] text-foreground outline-none placeholder:text-muted-foreground/60 focus:border-muted-foreground/50"
									/>
									<select
										value={d.reasoning}
										onChange={(e) => setDraft(m, { reasoning: e.target.value as PinDraft["reasoning"] })}
										aria-label={`${m.id} reasoning effort support`}
										data-testid={pinTestid("custom-pin-reasoning", m.id)}
										disabled={pinsBusy}
										className="h-7 shrink-0 rounded-sm border border-border bg-background px-1 font-ui text-[11px] text-foreground outline-none focus:border-muted-foreground/50"
									>
										<option value="">Reasoning effort: Use reported</option>
										<option value="on">Reasoning effort: Supported</option>
										<option value="off">Reasoning effort: Not supported</option>
									</select>
								</div>
							);
						})}
					</div>
					<div className="flex items-center gap-2">
						{pinsError && (
							<p role="alert" data-testid="custom-pins-error" className="text-[11px] text-error">
								{pinsError}
							</p>
						)}
						<button
							type="button"
							onClick={() => void savePins()}
							disabled={pinsBusy || !dirty}
							data-testid="custom-pins-save"
							className="ml-auto shrink-0 text-xs text-foreground underline-offset-2 hover:underline disabled:text-muted-foreground/40 disabled:no-underline"
						>
							{pinsBusy ? "Saving…" : "Save limits"}
						</button>
					</div>
				</div>
			)}
			<div className="flex flex-col gap-1 text-[11px] text-muted-foreground" data-testid="custom-help">
				{!setup && models.length > 0 && <p data-testid="custom-budget-help">Budget pins do not resize backend context. Blank uses reported limits, then fallback (8192 context / 4096 output). Custom pricing is unknown.</p>}
				<p data-testid="custom-reasoning-help">Reasoning support is a capability declaration. The effort picker’s Off may not disable a custom backend’s default thinking.</p>
			</div>
			{(error || pinsError) && <button type="button" data-testid="custom-reload" onClick={() => void onReload()} className="text-left text-xs underline">Reload configuration</button>}
			{error && (
				<p role="alert" data-testid="custom-error" className="text-xs text-error">
					{error}
				</p>
			)}
		</div>
	);
}
