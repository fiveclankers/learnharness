import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { newAnswerResult, newPlanBlockMessage, newSideThreadId, newUserMessage, randomUuid } from "../src/core/index.ts";
import { apiRequestRefusal, browserHostAllowed } from "../src/server/desktop-access.ts";

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function withCrypto(replacement: unknown, run: () => void): void {
	const original = Object.getOwnPropertyDescriptor(globalThis, "crypto");
	Object.defineProperty(globalThis, "crypto", { value: replacement, configurable: true });
	try {
		run();
	} finally {
		if (original) Object.defineProperty(globalThis, "crypto", original);
	}
}

describe("randomUuid", () => {
	it("returns valid RFC 4122 v4 UUIDs natively", () => {
		const seen = new Set<string>();
		for (let i = 0; i < 10; i++) {
			const id = randomUuid();
			assert.match(id, UUID_V4_RE);
			seen.add(id);
		}
		assert.equal(seen.size, 10);
	});

	it("falls back to crypto.getRandomValues when crypto.randomUUID is undefined", () => {
		const realCrypto = globalThis.crypto;
		let getRandomValuesCalls = 0;
		withCrypto(
			{
				randomUUID: undefined,
				getRandomValues: <T extends ArrayBufferView>(array: T): T => {
					getRandomValuesCalls++;
					return realCrypto.getRandomValues(array);
				},
			},
			() => {
				const seen = new Set<string>();
				for (let i = 0; i < 10; i++) {
					const id = randomUuid();
					assert.match(id, UUID_V4_RE);
					seen.add(id);
				}
				assert.equal(seen.size, 10);
				assert.equal(getRandomValuesCalls, 10);
			},
		);
	});

	it("falls back to Math.random when crypto is completely absent", () => {
		withCrypto(undefined, () => {
			const id = randomUuid();
			assert.match(id, UUID_V4_RE);
		});
	});
});

describe("client message constructors without crypto.randomUUID", () => {
	it("newUserMessage, newAnswerResult, newPlanBlockMessage, and newSideThreadId succeed when randomUUID is undefined", () => {
		const realCrypto = globalThis.crypto;
		withCrypto(
			{
				randomUUID: undefined,
				getRandomValues: realCrypto.getRandomValues.bind(realCrypto),
			},
			() => {
				const userMsg = newUserMessage("Hello from phone");
				assert.match(userMsg.id, /^msg_[a-z0-9]+_[0-9a-f]{8}$/);
				assert.equal(userMsg.role, "user");

				const answerMsg = newAnswerResult("call_1", "question", {
					kind: "check",
					questionText: "Test question?",
					dontKnow: false,
					answers: [{ index: 0, label: "A" }],
					answeredAt: new Date().toISOString(),
				});
				assert.match(answerMsg.id, /^msg_[a-z0-9]+_[0-9a-f]{8}$/);
				assert.equal(answerMsg.role, "toolResult");

				const planMsg = newPlanBlockMessage("call_plan_1", { title: "Plan" });
				assert.match(planMsg.id, /^pb_[a-z0-9]+_[0-9a-f]{8}$/);

				const sideId = newSideThreadId();
				assert.match(sideId, /^side_[a-z0-9]+_[0-9a-f]{8}$/);
			},
		);
	});
});

describe("LAN host and request access", () => {
	const browserEnv = { LH_DESKTOP_SERVER: undefined, LH_DESKTOP_API_SECRET: undefined };

	it("allows http://192.168.1.9:3000 same-origin GET and POST requests", () => {
		const getReq = new Request("http://192.168.1.9:3000/api/chats", {
			method: "GET",
			headers: { host: "192.168.1.9:3000" },
		});
		assert.equal(apiRequestRefusal(getReq, browserEnv), undefined);

		const postReq = new Request("http://192.168.1.9:3000/api/chat", {
			method: "POST",
			headers: {
				host: "192.168.1.9:3000",
				origin: "http://192.168.1.9:3000",
				"sec-fetch-site": "same-origin",
			},
		});
		assert.equal(apiRequestRefusal(postReq, browserEnv), undefined);
	});

	it("rejects .local and .ts.net hostnames by default when LH_ALLOW_LAN is unset", () => {
		assert.equal(browserHostAllowed("my-pc.local:3000", browserEnv), false);
		assert.equal(browserHostAllowed("pc.tailnet.ts.net:3000", browserEnv), false);
	});

	it("allows valid .local and .ts.net hostnames when LH_ALLOW_LAN=1 while rejecting invalid and public domains", () => {
		const lanEnv = { ...browserEnv, LH_ALLOW_LAN: "1" };

		assert.equal(browserHostAllowed("my-pc.local:3000", lanEnv), true);
		assert.equal(browserHostAllowed("MY-PC.LOCAL", lanEnv), true);
		assert.equal(browserHostAllowed("pc.tailnet.ts.net:3000", lanEnv), true);
		assert.equal(browserHostAllowed("box.ts.net", lanEnv), true);

		for (const bad of ["evil.com", "my-pc.local.evil.com", "pc.ts.net.evil.com", ".local", "foo..local", "-bad.local", "bad-.local", "local", "ts.net", ".ts.net"]) {
			assert.equal(browserHostAllowed(bad, lanEnv), false, bad);
		}
	});

	it("still blocks cross-site POSTs on LAN hosts when LH_ALLOW_LAN=1", () => {
		const lanEnv = { ...browserEnv, LH_ALLOW_LAN: "1" };

		const okPost = new Request("http://my-pc.local:3000/api/chat", {
			method: "POST",
			headers: {
				host: "my-pc.local:3000",
				origin: "http://my-pc.local:3000",
				"sec-fetch-site": "same-origin",
			},
		});
		assert.equal(apiRequestRefusal(okPost, lanEnv), undefined);

		const crossSiteHeaderPost = new Request("http://pc.tailnet.ts.net:3000/api/chat", {
			method: "POST",
			headers: {
				host: "pc.tailnet.ts.net:3000",
				origin: "http://pc.tailnet.ts.net:3000",
				"sec-fetch-site": "cross-site",
			},
		});
		assert.match(apiRequestRefusal(crossSiteHeaderPost, lanEnv) ?? "", /Cross-site/);

		const mismatchedOriginPost = new Request("http://my-pc.local:3000/api/chat", {
			method: "POST",
			headers: {
				host: "my-pc.local:3000",
				origin: "http://evil.com",
				"sec-fetch-site": "same-origin",
			},
		});
		assert.match(apiRequestRefusal(mismatchedOriginPost, lanEnv) ?? "", /Cross-site/);
	});
});
