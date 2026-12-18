/**
 * Session-expiry handling (multi-user wave): the ONE fetch interceptor and
 * the event stream probe pause the lesson on confirmed sign-out.
 * These are plain functions (the server-events test idiom: the wiring is
 * driven directly, no React).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createNotifyHub, installSessionGuard, isSignedOutResponse, probeSession, SESSION_EXPIRED_EVENT, sessionExpiredLocation, wireSource, type NotifySource } from "../components/server-events.tsx";
import { checkWorkspace, watchSessionActivity } from "../components/session-auth.ts";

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
		assert.equal(expired, 1, "one recovery prompt, not three");
		next = () => new Response("ok");
		await window.fetch("/api/d"); await handle.inspected;
		assert.equal(expired, 1, "already announced");
		handle.uninstall();
	});

	it("keeps the workspace on local requests without modifying uploads or sending it to other origins", async () => {
		const window = Object.assign(fakeWindow(), { location: { origin: "https://learn.example" } });
		const calls: RequestInit[] = [];
		const guard = installSessionGuard(window, async (_input, init) => { calls.push(init ?? {}); return new Response(); }, "original");
		const data = new FormData(); data.append("answer", "my answer");
		await window.fetch("/api/chat", { method: "POST", body: data });
		await window.fetch(new Request("https://learn.example/api/chats", { headers: { accept: "application/json" } }));
		await window.fetch("https://elsewhere.example/api/chat");
		assert.equal(calls[0]?.body, data);
		assert.equal(new Headers(calls[0]?.headers).get("x-lh-workspace"), "original");
		assert.equal(new Headers(calls[1]?.headers).get("accept"), "application/json");
		assert.equal(new Headers(calls[1]?.headers).get("x-lh-workspace"), "original");
		assert.equal(calls[2]?.headers, undefined);
		guard.uninstall();
	});

	it("a late 401 from the old session cannot interrupt a recovered lesson; a new expiry still can", async () => {
		const window = fakeWindow();
		const late = Promise.withResolvers<Response>();
		let pauses = 0;
		window.addEventListener(SESSION_EXPIRED_EVENT, () => { pauses++; });
		const guard = installSessionGuard(window, async input => input === "/late" ? late.promise : signedOut());
		const old = window.fetch("/late");
		guard.reset();
		late.resolve(signedOut()); await old; await guard.inspected;
		assert.equal(pauses, 0);
		await window.fetch("/new"); await guard.inspected;
		assert.equal(pauses, 1);
		guard.uninstall();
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

	it("keeps the original page when an expired write has just returned", async () => {
		const window = fakeWindow();
		const handle = installSessionGuard(window, async () => signedOut());
		let protectedDraft = false;
		window.addEventListener(SESSION_EXPIRED_EVENT, () => { protectedDraft = handle.pendingWrite; });
		await window.fetch("/api/chat", { method: "POST" });
		await handle.inspected;
		assert.equal(protectedDraft, true);
		assert.equal(handle.pendingWrite, false);
		handle.uninstall();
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

it("only the original account can recover a lesson", async () => {
	const check = (response: Response) => checkWorkspace(async () => response, "original", new AbortController().signal);
	assert.equal(await check(signedOut()), "signed-out");
	assert.equal(await check(new Response(null, { status: 503 })), "unavailable");
	assert.equal(await check(Response.json({ workspace: "other" })), "different");
	assert.equal(await check(Response.json({ workspace: "original" })), "confirmed");
});

it("foreground checks stop on inactivity, resume on return and coalesce wake signals", async t => {
	let clock = 1000, checks = 0, focused = true;
	t.mock.method(Date, "now", () => clock);
	const document = Object.assign(new EventTarget(), { visibilityState: "visible", hasFocus: () => focused });
	let tick!: () => void;
	const win = Object.assign(new EventTarget(), {
		document, setInterval(fn: () => void) { tick = fn; return 1; }, clearInterval() {},
	});
	const stop = watchSessionActivity(win as unknown as Window, async () => { checks++; });
	clock += 60_000; tick(); await Promise.resolve();
	assert.equal(checks, 1);
	document.visibilityState = "hidden";
	clock += 60_000; tick(); win.dispatchEvent(new Event("focus"));
	assert.equal(checks, 1);
	document.visibilityState = "visible"; focused = false;
	document.dispatchEvent(new Event("visibilitychange")); tick();
	assert.equal(checks, 1);
	focused = true;
	win.dispatchEvent(new Event("focus")); document.dispatchEvent(new Event("visibilitychange"));
	await Promise.resolve();
	assert.equal(checks, 2);
	clock += 6 * 60_000; tick();
	assert.equal(checks, 2, "a forgotten foreground tab is idle too");
	win.dispatchEvent(new Event("pageshow")); await Promise.resolve();
	assert.equal(checks, 3);
	stop(); clock += 60_000; win.dispatchEvent(new Event("focus"));
	assert.equal(checks, 3);
});

it("decides from live drafts and never carries a previous lesson's draft guard forward", () => {
	const hub = createNotifyHub();
	let text = "";
	const off = hub.onDraftCheck(() => !!text);
	assert.equal(hub.hasDraft(), false);
	text = "answer typed during the session check";
	assert.equal(hub.hasDraft(), true);
	off();
	assert.equal(hub.hasDraft(), false);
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
