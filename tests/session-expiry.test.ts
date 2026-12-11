/**
 * Session-expiry handling (multi-user wave): the ONE fetch interceptor and
 * the EventSource probe that send a signed-out browser to the login route.
 * These are plain functions (the server-events test idiom: the wiring is
 * driven directly, no React).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createNotifyHub, installSessionGuard, isSignedOutResponse, probeSession, SESSION_EXPIRED_EVENT, sessionExpiredLocation, wireSource, type NotifySource } from "../components/server-events.tsx";

const signedOut = () => Response.json({ error: "Not signed in" }, { status: 401 });

/** The smallest Window-ish surface the guard touches (Node has no Window). */
function fakeWindow() {
	const listeners = new Map<string, Set<EventListener>>();
	const target = {
		fetch: (async () => new Response("ok")) as typeof fetch,
		dispatchEvent(event: Event): boolean {
			for (const listener of listeners.get(event.type) ?? []) listener(event);
			return true;
		},
		addEventListener(type: string, listener: EventListener) {
			listeners.set(type, (listeners.get(type) ?? new Set()).add(listener));
		},
		removeEventListener(type: string, listener: EventListener) {
			listeners.get(type)?.delete(listener);
		},
	};
	return target as unknown as Window & typeof target;
}


describe("isSignedOutResponse", () => {
	it("is true only for the gate's exact verdict — status AND body", async () => {
		assert.equal(await isSignedOutResponse(signedOut()), true);
		assert.equal(await isSignedOutResponse(Response.json({ error: "Invalid API key" }, { status: 401 })), false, "a provider's own 401 is not the gate");
		assert.equal(await isSignedOutResponse(Response.json({ error: "Not signed in" }, { status: 403 })), false);
		assert.equal(await isSignedOutResponse(Response.json({ error: "Not signed in" }, { status: 503 })), false, "an IdP outage is never 'signed out'");
		assert.equal(await isSignedOutResponse(new Response("not json", { status: 401 })), false);
		assert.equal(await isSignedOutResponse(new Response()), false);
	});

	it("does not consume the caller's response body", async () => {
		const response = signedOut();
		await isSignedOutResponse(response);
		assert.deepEqual(await response.json(), { error: "Not signed in" }, "still readable by the real caller");
	});
});

describe("the fetch interceptor", () => {
	it("returns the ORIGINAL promise, untouched, for every response", async () => {
		const window = fakeWindow();
		const calls: string[] = [];
		window.fetch = (async (input) => { calls.push(String(input)); return new Response("body"); }) as typeof fetch;
		const handle = installSessionGuard(window);
		const response = await window.fetch("/api/chats");
		assert.equal(await response.text(), "body");
		assert.deepEqual(calls, ["/api/chats"]);
		handle.uninstall();
	});

	it("announces expiry ONCE for a burst of gate 401s, and never for other statuses", async () => {
		const window = fakeWindow();
		let expired = 0;
		window.addEventListener(SESSION_EXPIRED_EVENT, () => { expired++; });
		let next: () => Response = () => signedOut();
		window.fetch = (async () => next()) as typeof fetch;
		const handle = installSessionGuard(window);
		await window.fetch("/api/a"); await window.fetch("/api/b"); await window.fetch("/api/c");
		await handle.inspected;
		assert.equal(expired, 1, "one navigation, not three");
		assert.equal(handle.guard.redirecting, true);
		next = () => new Response("ok");
		await window.fetch("/api/d"); await handle.inspected;
		assert.equal(expired, 1, "already announced");
		handle.uninstall();
	});

	it("stays silent for a non-gate 401 and for a rejected fetch", async () => {
		const window = fakeWindow();
		let expired = 0;
		window.addEventListener(SESSION_EXPIRED_EVENT, () => { expired++; });
		window.fetch = (async () => Response.json({ error: "quota" }, { status: 401 })) as typeof fetch;
		const handle = installSessionGuard(window);
		await window.fetch("/api/x"); await handle.inspected;
		window.fetch = (async () => { throw new TypeError("network"); }) as typeof fetch;
		handle.uninstall();
		const again = installSessionGuard(window);
		await assert.rejects(window.fetch("/api/y"), /network/);
		await again.inspected;
		assert.equal(expired, 0);
		again.uninstall();
	});

	it("uninstall restores exactly the fetch that was there", async () => {
		const window = fakeWindow();
		const original = window.fetch;
		const first = installSessionGuard(window);
		const wrapped = window.fetch;
		assert.notEqual(wrapped, original);
		first.uninstall();
		assert.equal(window.fetch, original);
		// A stale uninstall must not clobber a LATER guard's wrapper.
		const second = installSessionGuard(window);
		first.uninstall();
		assert.notEqual(window.fetch, original, "the second guard is still installed");
		second.uninstall();
		assert.equal(window.fetch, original);
	});
});

describe("probeSession", () => {
	it("reports signed-out only on the gate's verdict", async () => {
		assert.equal(await probeSession(async () => signedOut()), "signed-out");
		assert.equal(await probeSession(async () => Response.json({ user: { sub: "u" } })), "ok");
		assert.equal(await probeSession(async () => new Response("unavailable", { status: 503 })), "ok", "an IdP outage keeps the user in place");
		assert.equal(await probeSession(async () => { throw new TypeError("offline"); }), "ok", "so does a network error");
	});
});

describe("sessionExpiredLocation", () => {
	it("targets the login route with the current path encoded as returnTo", () => {
		assert.equal(sessionExpiredLocation("/chat/abc"), "/api/auth/login?returnTo=%2Fchat%2Fabc");
		assert.equal(sessionExpiredLocation(""), "/api/auth/login?returnTo=%2F");
		assert.equal(sessionExpiredLocation("/chat/new?mode=practice"), "/api/auth/login?returnTo=%2Fchat%2Fnew%3Fmode%3Dpractice");
	});
});

describe("wireSource", () => {
	it("forwards a source error to the channel-error callback, and tolerates a source without one", () => {
		const hub = createNotifyHub();
		let errors = 0;
		// A fake that captures the callback so the test can drop the channel.
		let drop: (() => void) | undefined;
		const source: NotifySource = {
			close() {}, onOpen() {}, onEvent() {},
			onError(cb: () => void) { drop = cb; },
		};
		const disconnect = wireSource(source, hub, () => { errors++; });
		drop!();
		assert.equal(errors, 1);
		disconnect();
		// A source with no error surface simply never reports one.
		const bare: NotifySource = { close() {}, onOpen() {}, onEvent() {} };
		assert.doesNotThrow(() => wireSource(bare, hub, () => { errors += 100; }));
		assert.equal(errors, 1);
	});
});
