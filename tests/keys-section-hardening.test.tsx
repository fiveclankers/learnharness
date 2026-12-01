import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { CustomEndpointEditor, KeysSection } from "../components/settings/keys-section.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import type { CustomModelOverride } from "../src/core";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement,
	HTMLInputElement: dom.window.HTMLInputElement,
	CustomEvent: dom.window.CustomEvent,
	IS_REACT_ACT_ENVIRONMENT: true,
});

const originalFetch = globalThis.fetch;
let root: Root | undefined;
let host: HTMLElement | undefined;

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
	root = undefined;
	host = undefined;
	globalThis.fetch = originalFetch;
});

test("clean CustomEndpointEditor advances revision and re-syncs drafts when revision0 advances externally", async () => {
	let capturedIfMatch: string | null = null;
	globalThis.fetch = async (input, init) => {
		if (String(input) === "/api/custom-provider" && init?.method === "POST") {
			const headers = new Headers(init.headers);
			capturedIfMatch = headers.get("if-match");
			return Response.json({ ok: true });
		}
		return Response.json({});
	};

	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);

	const initialStatus = {
		id: "custom-1",
		label: "My Endpoint",
		baseUrl: "http://localhost:11434/v1",
		authMode: "keyless" as const,
		keySource: "none" as const,
		keyPresent: false,
		keyReuseRequired: false,
		models: [{ id: "model-1", context: 2048, maxTokens: 1024 }],
		overrides: {} as Record<string, CustomModelOverride>,
		manualModels: [],
		revision: '"rev-1"',
	};

	let setEditorState!: (props: { revision0: string; status: typeof initialStatus }) => void;
	function TestWrapper() {
		const [props, setProps] = React.useState({ revision0: '"rev-1"', status: initialStatus });
		setEditorState = setProps;
		return (
			<InteractionLayersProvider>
				<CustomEndpointEditor
					active={true}
					status={props.status}
					revision0={props.revision0}
					onReload={() => {}}
					onSaved={() => {}}
					onPinsSaved={() => {}}
					onCancel={() => {}}
				/>
			</InteractionLayersProvider>
		);
	}

	await act(async () => root!.render(<TestWrapper />));

	const pinContextInput = host.querySelector<HTMLInputElement>('[data-testid="custom-pin-context-model-1"]')!;
	assert.ok(pinContextInput);
	assert.equal(pinContextInput.value, "");

	// Clean editor: externally advance revision0 to "rev-2" with updated overrides
	const updatedStatusClean = {
		...initialStatus,
		overrides: { "model-1": { context: 4096 } },
		revision: '"rev-2"',
	};
	await act(async () => {
		setEditorState({ revision0: '"rev-2"', status: updatedStatusClean });
	});

	// Drafts re-synced to match the new server revision
	assert.equal(pinContextInput.value, "4096", "clean editor must re-sync drafts to match external revision");

	// Trigger Connect on clean editor — must send "rev-2"
	const saveBtn = host.querySelector<HTMLButtonElement>('[data-testid="custom-save"]')!;
	assert.ok(saveBtn);
	await act(async () => {
		saveBtn.click();
	});
	assert.equal(capturedIfMatch, '"rev-2"', "clean editor must advance if-match to rev-2");
});

test("dirty CustomEndpointEditor retains its original if-match revision when revision0 advances externally", async () => {
	let capturedIfMatch: string | null = null;
	globalThis.fetch = async (input, init) => {
		if (String(input) === "/api/custom-provider" && init?.method === "PATCH") {
			const headers = new Headers(init.headers);
			capturedIfMatch = headers.get("if-match");
			return Response.json({ ok: true });
		}
		return Response.json({});
	};

	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);

	const initialStatus = {
		id: "custom-1",
		label: "My Endpoint",
		baseUrl: "http://localhost:11434/v1",
		authMode: "keyless" as const,
		keySource: "none" as const,
		keyPresent: false,
		keyReuseRequired: false,
		models: [{ id: "model-1", context: 2048, maxTokens: 1024 }],
		overrides: {} as Record<string, CustomModelOverride>,
		manualModels: [],
		revision: '"rev-1"',
	};

	let setEditorState!: (props: { revision0: string; status: typeof initialStatus }) => void;
	function TestWrapper() {
		const [props, setProps] = React.useState({ revision0: '"rev-1"', status: initialStatus });
		setEditorState = setProps;
		return (
			<InteractionLayersProvider>
				<CustomEndpointEditor
					active={true}
					status={props.status}
					revision0={props.revision0}
					onReload={() => {}}
					onSaved={() => {}}
					onPinsSaved={() => {}}
					onCancel={() => {}}
				/>
			</InteractionLayersProvider>
		);
	}

	await act(async () => root!.render(<TestWrapper />));

	// Make the editor dirty by changing a pin limit option
	const pinSelect = host.querySelector<HTMLSelectElement>('[data-testid="custom-pin-reasoning-model-1"]')!;
	assert.ok(pinSelect);
	Object.defineProperty(pinSelect, "value", { value: "on", configurable: true });
	await act(async () => {
		pinSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
	});

	// Externally advance revision0 to "rev-3" while editor is dirty
	const updatedStatusExternal = {
		...initialStatus,
		revision: '"rev-3"',
	};
	await act(async () => {
		setEditorState({ revision0: '"rev-3"', status: updatedStatusExternal });
	});

	// Trigger Save limits on dirty editor — must retain "rev-1"
	const savePinsBtn = host.querySelector<HTMLButtonElement>('[data-testid="custom-pins-save"]')!;
	assert.ok(savePinsBtn);
	await act(async () => {
		savePinsBtn.click();
	});
	assert.equal(capturedIfMatch, '"rev-1"', "dirty editor must retain its prior revision without overwriting");
});

test("failed mutation (DELETE /api/keys/... returning 500) interrupting an in-flight reload() triggers recovery reload()", async () => {
	const initialKeys = [
		{
			id: "OPENAI_API_KEY",
			present: true,
			masked: "sk-test...1234 (51 chars)",
			source: "file" as const,
			shadowedByEnv: false,
			info: {
				id: "openai",
				envVar: "OPENAI_API_KEY",
				label: "OpenAI",
				docsUrl: "https://openai.com",
			},
		},
	];
	const initialProviders = [{ id: "openai", envVar: "OPENAI_API_KEY", label: "OpenAI" }];

	let reloadCallCount = 0;
	let notifySlowReloadStarted!: () => void;
	const slowReloadStarted = new Promise<void>((r) => {
		notifySlowReloadStarted = r;
	});
	let finishSlowReload!: () => void;
	const slowReloadWait = new Promise<void>((r) => {
		finishSlowReload = r;
	});

	let isFirstReload = true;

	globalThis.fetch = async (input, init) => {
		const url = String(input);
		const method = init?.method ?? "GET";

		if (url === "/api/keys" && method === "GET") {
			reloadCallCount++;
			if (!isFirstReload) {
				notifySlowReloadStarted();
				await slowReloadWait;
			}
			isFirstReload = false;
			return Response.json({ keys: initialKeys, providers: initialProviders });
		}

		if (url.startsWith("/api/custom-provider") && method === "GET") {
			return Response.json({ revision: '"r1"', providers: [] });
		}

		if (url === "/api/keys/OPENAI_API_KEY" && method === "DELETE") {
			return new Response(JSON.stringify({ error: "Server crashed during delete" }), {
				status: 500,
				headers: { "content-type": "application/json" },
			});
		}

		return Response.json({});
	};

	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);

	// Initial render and reload
	await act(async () => {
		root!.render(
			<InteractionLayersProvider>
				<KeysSection />
			</InteractionLayersProvider>,
		);
	});

	// Verify key row is present
	const keyRow = host.querySelector<HTMLElement>('[data-testid="key-openai_api_key"]');
	assert.ok(keyRow, "OpenAI key row must be present initially");

	// Click row to unfold the editor and delete button
	const rowBtn = host.querySelector<HTMLButtonElement>('[data-testid="key-openai_api_key-row"]');
	assert.ok(rowBtn);
	await act(async () => {
		rowBtn.click();
	});

	const deleteBtn = host.querySelector<HTMLButtonElement>('[data-testid="key-openai_api_key-delete"]');
	assert.ok(deleteBtn, "Delete button must be visible when expanded");

	const refreshBtn = host.querySelector<HTMLButtonElement>('[data-testid="refresh-providers"]');
	assert.ok(refreshBtn);

	// Start refresh in background (will be in flight)
	let refreshPromise: Promise<void> | null = null;
	await act(async () => {
		refreshPromise = (async () => {
			refreshBtn.click();
		})();
	});

	// Wait until the slow GET /api/keys is actively in-flight
	await slowReloadStarted;

	// Now trigger the DELETE mutation while reload is in flight
	await act(async () => {
		deleteBtn.click();
	});

	// Finish the slow reload and wait for recovery reload to settle
	await act(async () => {
		finishSlowReload();
		await refreshPromise;
		await new Promise((r) => setTimeout(r, 20));
	});

	// Verify that error is displayed and the key row is still in the document because of recovery reload
	const keyRowAfter = host.querySelector<HTMLElement>('[data-testid="key-openai_api_key"]');
	assert.ok(keyRowAfter, "prior saved state must appear after recovery reload");
	const errorEl = host.querySelector<HTMLElement>('[data-testid="key-openai_api_key-error"]');
	assert.ok(errorEl);
	assert.match(errorEl.textContent ?? "", /Server crashed during delete/);
	assert.ok(reloadCallCount >= 3, `must have triggered initial reload, interrupted reload, and recovery reload (actual: ${reloadCallCount})`);
});

test("savePins returning new ETag does not roll back revision or saved pins when parent reload does not update revision0", async () => {
	let capturedPostIfMatch: string | null = null;
	globalThis.fetch = async (input, init) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		if (url === "/api/custom-provider" && method === "PATCH") {
			return new Response(JSON.stringify({ overrides: { "model-1": { reasoning: true } } }), {
				status: 200,
				headers: { "content-type": "application/json", etag: '"rev-2"' },
			});
		}
		if (url === "/api/custom-provider" && method === "POST") {
			capturedPostIfMatch = (init?.headers as Record<string, string>)?.["if-match"] ?? null;
			return new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { "content-type": "application/json", etag: '"rev-3"' },
			});
		}
		return Response.json({});
	};

	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);

	const initialStatus = {
		id: "custom-1",
		label: "My Endpoint",
		baseUrl: "http://localhost:11434/v1",
		authMode: "keyless" as const,
		keySource: "none" as const,
		keyPresent: false,
		keyReuseRequired: false,
		models: [{ id: "model-1", context: 2048, maxTokens: 1024 }],
		overrides: {} as Record<string, CustomModelOverride>,
		manualModels: [],
		revision: '"rev-1"',
	};

	await act(async () => {
		root!.render(
			<InteractionLayersProvider>
				<CustomEndpointEditor
					active={true}
					status={initialStatus}
					revision0='"rev-1"'
					onReload={() => {}}
					onSaved={() => {}}
					onPinsSaved={async () => {
						// Simulate parent reload failing so revision0 stays '"rev-1"'
					}}
					onCancel={() => {}}
				/>
			</InteractionLayersProvider>,
		);
	});

	const pinSelect = host.querySelector<HTMLSelectElement>('[data-testid="custom-pin-reasoning-model-1"]')!;
	Object.defineProperty(pinSelect, "value", { value: "on", configurable: true });
	await act(async () => {
		pinSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
	});

	const savePinsBtn = host.querySelector<HTMLButtonElement>('[data-testid="custom-pins-save"]')!;
	await act(async () => {
		savePinsBtn.click();
	});

	// Saved reasoning pin must remain "on" (not rolled back to default/auto)
	assert.equal(pinSelect.value, "on", "saved reasoning pin must not roll back when revision0 stays stale");

	// Subsequent POST must send the new '"rev-2"' ETag, not stale '"rev-1"'
	const saveBtn = host.querySelector<HTMLButtonElement>('[data-testid="custom-save"]')!;
	assert.ok(saveBtn);
	await act(async () => {
		saveBtn.click();
	});
	assert.equal(capturedPostIfMatch, '"rev-2"', "subsequent POST must send updated ETag from savePins");
});

test("untouched editor with pinned model still advances revision when external update removes that model", async () => {
	let capturedPostIfMatch: string | null = null;
	globalThis.fetch = async (input, init) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		if (url === "/api/custom-provider" && method === "POST") {
			capturedPostIfMatch = (init?.headers as Record<string, string>)?.["if-match"] ?? null;
			return new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { "content-type": "application/json", etag: '"rev-3"' },
			});
		}
		return Response.json({});
	};

	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);

	const initialStatus = {
		id: "custom-1",
		label: "My Endpoint",
		baseUrl: "http://localhost:11434/v1",
		authMode: "keyless" as const,
		keySource: "none" as const,
		keyPresent: false,
		keyReuseRequired: false,
		models: [{ id: "model-pinned", context: 2048, maxTokens: 1024 }],
		overrides: { "model-pinned": { reasoning: true } } as Record<string, CustomModelOverride>,
		manualModels: [],
		revision: '"rev-1"',
	};

	let setEditorState!: (props: { revision0: string; status: typeof initialStatus }) => void;
	function TestWrapper() {
		const [props, setProps] = React.useState({ revision0: '"rev-1"', status: initialStatus });
		setEditorState = setProps;
		return (
			<InteractionLayersProvider>
				<CustomEndpointEditor
					active={true}
					status={props.status}
					revision0={props.revision0}
					onReload={() => {}}
					onSaved={() => {}}
					onPinsSaved={() => {}}
					onCancel={() => {}}
				/>
			</InteractionLayersProvider>
		);
	}

	await act(async () => root!.render(<TestWrapper />));

	// External update advances revision to rev-2, removes the pinned model, and updates label
	await act(async () => {
		setEditorState({
			revision0: '"rev-2"',
			status: {
				...initialStatus,
				label: "Renamed Externally",
				models: [{ id: "model-new", context: 4096, maxTokens: 2048 }],
				overrides: {},
				revision: '"rev-2"',
			},
		});
	});

	// Next POST from untouched editor must send '"rev-2"', not stale '"rev-1"'
	const saveBtn = host.querySelector<HTMLButtonElement>('[data-testid="custom-save"]')!;
	assert.ok(saveBtn);
	await act(async () => {
		saveBtn.click();
	});
	assert.equal(capturedPostIfMatch, '"rev-2"', "untouched editor must advance revision even when external update removes a pinned model");
});
