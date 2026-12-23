import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { getEventListeners } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, afterEach, test, type TestContext } from "node:test";
import { NextRequest } from "next/server";
import type { UserPaths } from "../config.ts";
import type { SyncDirection, SyncStatus } from "../src/core/session-sync.ts";
import type { Exchange, WatchReply, WatchRequest } from "../src/server/session-sync/protocol.ts";

// Config and the app route barrel both capture process state at import time.
const root = mkdtempSync(join(tmpdir(), "lh-sync-routes-"));
const issuer = "https://issuer.invalid/sync";
process.env.LH_DATA_DIR = root;
process.env.LH_AUTH_FILE = join(root, "auth.json");
writeFileSync(process.env.LH_AUTH_FILE, "{}");
process.env.LH_OIDC_ISSUER = issuer;
process.env.LH_OIDC_CLIENT_ID = "sync-tests";
delete process.env.LH_OIDC_STATE_KEY;
delete process.env.LH_OIDC_CLIENT_SECRET;
delete process.env.LH_DESKTOP_SERVER;
delete process.env.LH_DESKTOP_API_SECRET;
const fetch = globalThis.fetch;
let calls = 0;
globalThis.fetch = async () => { calls++; throw Error("Unexpected network request"); };
after(() => {
	globalThis.fetch = fetch;
	rmSync(root, { recursive: true, force: true });
	assert.equal(calls, 0);
});

const { userPaths } = await import("../config.ts");
const { runAs, setRequestUserForTests, USER_HEADERS, NOT_SIGNED_IN } = await import("../src/server/request-user.ts");
const { setSessionVerifierForTests, currentWorkspaceBinding } = await import("../src/server/hosted-sessions.ts");
const { resolveSourcePath } = await import("../src/agent/tools/fs-shared.ts");
const { digest, uuid } = await import("../src/store/learning-archives/records.ts");
const { branchKey } = await import("../src/server/learning-archives/receipts.ts");
const { readArchive } = await import("../src/server/learning-archives/codec.ts");
const { initializeSessionSync } = await import("../src/server/session-sync/runner.ts");
const { claimWorkspaceUse, withArchiveCut, workspaceOwner } = await import("../src/core/workspace-use.ts");
const { chatStore } = await import("../src/store/chats.ts");
const watches = await import("../src/server/session-sync/watch.ts");
const { proxy } = await import("../proxy.ts");
const { POST } = await import("../app/api/session-sync/route.ts");
const { GET, POST: manage } = await import("../app/api/session-sync/peers/route.ts");
const { GET: listChats } = await import("../app/api/chats/route.ts");

afterEach(() => {
	setSessionVerifierForTests(undefined);
	setRequestUserForTests(undefined);
	process.env.LH_OIDC_ISSUER = issuer;
	delete process.env.LH_DESKTOP_SERVER;
	delete process.env.LH_DESKTOP_API_SECRET;
});

const origin = "http://localhost:3000";
const path = "/api/session-sync";
const control = path + "/peers";
const at = "2026-02-01T00:00:00.000Z";
const privateValues = new Set([root, "PRIVATE_", "lhs1_"]);
function contained(text: string) {
	// Don't let the assertion reporter print credentials even on a regression.
	for (const value of privateValues) assert.ok(!text.includes(value), "private data left its workspace");
}
function user(sub: string = randomUUID()) {
	const paths = runAs({ sub }, () => userPaths());
	writeFileSync(paths.authFile, "{}");
	privateValues.add(sub);
	privateValues.add(basename(paths.data));
	return { sub, ...paths, registry: join(paths.data, ".learning-archives", "session-sync.json") };
}
type User = UserPaths & { sub: string; registry: string };
function chat(id: string, title = id) {
	return { id, title, createdAt: at, updatedAt: at, messages: [] };
}
function save(u: User, id: string, title = id) {
	mkdirSync(u.chats, { recursive: true });
	writeFileSync(join(u.chats, `${id}.json`), JSON.stringify(chat(id, title)));
}
function invitation(chatId: string, title = chatId) {
	return { offerId: randomUUID(), chatId, identity: branchKey(chat(chatId)), title };
}
function post(body: unknown, headers: HeadersInit = {}, url = path) {
	const h = new Headers(headers);
	if (!h.has("content-type")) h.set("content-type", "application/json");
	return new Request(origin + url, { method: "POST", headers: h, body: typeof body === "string" ? body : JSON.stringify(body) });
}
async function as(u: User, handler: () => Promise<Response>) {
	setRequestUserForTests({ sub: u.sub });
	try { return await handler(); } finally { setRequestUserForTests(undefined); }
}
function browser(u: User, body?: unknown, headers: Record<string, string> = {}) {
	return as(u, () => body === undefined ? GET(new Request(origin + control)) : manage(post(body, { origin, ...headers }, control)));
}
function checked(res: Response, status: number) {
	contained(JSON.stringify([...res.headers]));
	assert.equal(res.status, status);
	assert.equal(res.headers.get("cache-control"), "no-store");
	assert.equal(res.headers.get("x-content-type-options"), "nosniff");
	assert.ok(!res.headers.has("access-control-allow-origin"));
}
async function json<T>(response: Promise<Response>, status = 200): Promise<T> {
	const res = await response;
	checked(res, status);
	assert.ok(res.headers.get("content-type")?.startsWith("application/json"));
	const text = await res.text();
	contained(text);
	return JSON.parse(text);
}
async function refused(response: Promise<Response>, status: number, code: string) {
	const body = await json<{ code: string; error: string }>(response, status);
	assert.deepEqual(Object.keys(body).sort(), ["code", "error"]);
	assert.equal(body.code, code);
	assert.ok(typeof body.error === "string" && body.error.length > 0);
}
async function unread(req: Request, status = 401, code = "unauthorized") {
	await refused(POST(req), status, code);
	assert.equal(req.bodyUsed, false);
}
const action = (u: User, body?: unknown) => json<SyncStatus>(browser(u, body));
async function issue(u: User, allow: SyncDirection = "both", name = "Laptop") {
	const response = await browser(u, { op: "issue", name: ` ${name} `, allow });
	checked(response, 200);
	const { token, ...status }: SyncStatus = await response.json();
	assert.ok(token && /^lhs1_[A-Za-z0-9_-]{43}$/.test(token));
	privateValues.add(digest(token));
	contained(JSON.stringify(status));
	const peer = status.peers.find(p => p.name === name)!;
	assert.ok(status.canHost && uuid.test(peer.id));
	assert.deepEqual(peer, { id: peer.id, name, allow, role: "host", autoOffer: false, autoAccept: "off", shares: [], running: false });
	return { peerId: peer.id, originId: randomUUID(), token };
}
type Link = { peerId: string; originId: string; token: string };
const auth = (link: Link) => ({ authorization: `Bearer ${link.token}` });
function envelope(link: Link, changes: Partial<Exchange> = {}): Exchange {
	return { v: 1, op: "exchange", originId: link.originId, offers: [], accepted: [], closed: [], acks: [], ...changes };
}
const send = (link: Link, changes?: Partial<Exchange>) => POST(post(envelope(link, changes), auth(link)));
const exchange = (link: Link, changes?: Partial<Exchange>) => json<Exchange>(send(link, changes));
const pull = (link: Link, offerId: string) => POST(post({ v: 1, op: "pull", originId: link.originId, offerId }, auth(link)));
function chunk(link: Link, offerId: string) {
	return post("x", { ...auth(link), "content-type": "application/octet-stream", "x-lh-sync": "1", "x-lh-origin": link.originId,
		"x-lh-offer": offerId, "x-lh-delivery": randomUUID(), "x-lh-revision": digest("x"), "x-lh-size": "1", "x-lh-offset": "0" });
}

function watch(link: Link, cursor: string | null = null): WatchRequest {
	return { v: 1, op: "watch", originId: link.originId, cursor };
}
const poll = (link: Link, cursor: string | null = null) => POST(post(watch(link, cursor), auth(link)));
async function changed(response: Promise<Response>, originId: string, offerIds: string[] | null, previous?: string) {
	const reply = await json<WatchReply>(response);
	const { cursor } = reply;
	assert.ok(uuid.test(cursor) && cursor !== previous && cursor !== originId);
	assert.deepEqual(reply, { v: 1, op: "watch", originId, cursor, offerIds });
	return cursor;
}
async function empty(response: Promise<Response>) {
	const res = await response;
	checked(res, 204);
	assert.equal(res.body, null);
}
async function hold(t: TestContext, link: Link, cursor: string, handler = POST) {
	const controller = new AbortController();
	const req = new Request(post(watch(link, cursor), auth(link)), { signal: controller.signal });
	const registered = Promise.withResolvers<void>();
	const attach = req.signal.addEventListener.bind(req.signal);
	// Registration and cursor comparison share one turn. Don't guess when the async owner read finishes.
	t.mock.method(req.signal, "addEventListener", (...args: Parameters<AbortSignal["addEventListener"]>) => {
		attach(...args);
		// The JSON reader also installs an abort listener while it owns the stream.
		if (args[0] === "abort" && req.bodyUsed && !req.body?.locked) registered.resolve();
	});
	const response = handler(req).then(res => {
		assert.equal(getEventListeners(req.signal, "abort").length, 0);
		return res;
	});
	await Promise.race([registered.promise, response.then(res => assert.fail(`watch returned ${res.status} before registration`))]);
	// Drain the admission lease before a synchronous store edit, without a timer.
	await refused(poll(link, cursor), 409, "sync_busy");
	return { response, abort: () => controller.abort() };
}
async function pairedHost(u: User, ...chatIds: string[]) {
	const link = await issue(u, "pull");
	for (const id of chatIds) save(u, id);
	await action(u, { op: "offer", peerId: link.peerId, chatIds });
	const { originId, offers } = await exchange(link);
	await exchange(link, { accepted: offers.map(s => s.offerId) });
	const cursor = await changed(poll(link), originId, null);
	return { link, originId, offers, cursor };
}

test("watch cannot pair, borrow an ambient identity or change either origin; it accepts only the exact pinned envelope", async () => {
	const a = user(), b = user(), unpaired = await issue(a), other = await issue(b);
	await refused(poll(unpaired), 409, "origin_mismatch");
	const link = { ...unpaired, originId: randomUUID() };
	const { originId } = await exchange(link);
	assert.deepEqual(await exchange(link), { ...envelope(link), originId, allow: "both" });
	await exchange(other);
	const forged = { cookie: "lh_session=good", "x-lh-user": b.sub, "x-lh-workspace": runAs(b, currentWorkspaceBinding)! };
	const body = watch(link);
	setSessionVerifierForTests(async () => ({ sub: b.sub, exp: 9999999999 }));
	await unread(post(body, forged));
	for (const authorization of ["", "Bearer lhs1_bad", `Bearer lhs1_${randomBytes(32).toString("base64url")}`]) {
		await unread(post(body, { ...forged, authorization }));
	}
	for (const headers of [auth(other), auth(link)]) {
		await refused(POST(post(watch(unpaired), headers)), 409, "origin_mismatch");
	}
	await refused(POST(post(body, auth(other))), 409, "origin_mismatch");
	await refused(poll({ ...link, originId }), 409, "origin_mismatch");
	for (const patch of [{ v: 2 }, { originId: "bad" }, { cursor: undefined }, { cursor: 1 }, { cursor: "bad" },
		{ offerIds: [] }, { peerId: link.peerId }, { owner: b.sub }]) {
		await refused(POST(post({ ...body, ...patch }, auth(link))), 400, "invalid_body");
	}
	await unread(post(body, auth(link), path + "?watch"), 404, "not_found");
	const cursor = await changed(POST(post(body, { ...auth(link), ...forged })), originId, null);
	assert.equal(await changed(poll(link, randomUUID()), originId, null), cursor);
	await action(a, { op: "remove", peerId: link.peerId });
	await unread(post(watch(link, cursor), auth(link)));
});

test("held watches isolate simultaneous owners across bundles, release the writer and cut, and defer only live content", async t => {
	// Load independent module instances, as in separate Next route bundles.
	const http: { sessionSyncExchange: typeof POST } = await import(new URL("../src/server/session-sync/http.ts?duplicate", import.meta.url).href);
	const store: { chatStore: typeof chatStore } = await import(new URL("../src/store/chats.ts?duplicate", import.meta.url).href);
	const a = user(`org:${randomUUID()}/watch`), b = user();
	const left = await pairedHost(a, "shared", "second"), right = await pairedHost(b, "shared");
	save(a, "private");
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const [first, second] = await Promise.all([hold(t, left.link, left.cursor), hold(t, right.link, right.cursor, http.sessionSyncExchange)]);
	await action(a);
	await runAs(a, () => withArchiveCut(async () => {}));
	runAs(a, () => chatStore.renameChat("private", "PRIVATE_unshared"));
	runAs(b, () => chatStore.renameChat("shared", "PRIVATE_other_owner"));
	await changed(second.response, right.originId, [right.offers[0]!.offerId], right.cursor);
	const busy = () => refused(poll(left.link, left.cursor), 409, "sync_busy");
	await busy();
	const release = runAs(a, claimWorkspaceUse);
	try {
		runAs(a, () => {
			store.chatStore.renameChat("shared", "PRIVATE_prefix");
			store.chatStore.renameChat("shared", "PRIVATE_settled");
			t.mock.timers.tick(500);
		});
		await busy();
	} finally { release(); }
	runAs(a, () => t.mock.timers.tick(499));
	await busy();
	runAs(a, () => t.mock.timers.tick(1));
	await changed(first.response, left.originId, [left.offers[0]!.offerId], left.cursor);
});

test("watch retries retain unacknowledged edits, filter stopped shares and recover stale and restarted cursors", async t => {
	const u = user(), { link, originId, offers, cursor } = await pairedHost(u, "one", "two");
	const one = offers[0]!.offerId, two = offers[1]!.offerId;
	const pending = await hold(t, link, cursor);
	runAs(u, () => chatStore.renameChat("one", "PRIVATE_first"));
	const lost = await changed(pending.response, originId, [one], cursor);
	assert.equal(await changed(poll(link, cursor), originId, [one]), lost);
	runAs(u, () => chatStore.renameChat("two", "PRIVATE_second"));
	const combined = await changed(poll(link, cursor), originId, [one, two], lost);
	assert.equal(await changed(poll(link, lost), originId, null), combined);
	await action(u, { op: "stop", peerId: link.peerId, offerId: one });
	const filtered = await changed(poll(link, cursor), originId, [two], combined);
	const next = await hold(t, link, filtered);
	await action(u, { op: "stop", peerId: link.peerId, offerId: two });
	const stopped = await changed(next.response, originId, [], filtered);
	assert.equal(await changed(poll(link, cursor), originId, null), stopped);
	// The second bundle must invalidate the original bundle's slot too.
	const other: typeof watches = await import(new URL("../src/server/session-sync/watch.ts?duplicate", import.meta.url).href);
	other.dropWatch(runAs(u, workspaceOwner), link.peerId);
	await changed(poll(link, stopped), originId, null, stopped);
});

test("receive-only hosts wake for consent without disclosing IDs, even while a lesson is active", async t => {
	const u = user(), link = await issue(u, "push"), row = invitation("incoming");
	save(u, row.chatId);
	const { originId } = await exchange(link, { offers: [row] });
	const cursor = await changed(poll(link), originId, null);
	const pending = await hold(t, link, cursor);
	const release = runAs(u, claimWorkspaceUse);
	try {
		await action(u, { op: "accept", peerId: link.peerId, offerId: row.offerId, present: true });
		const accepted = await changed(pending.response, originId, [], cursor);
		assert.deepEqual((await exchange(link)).accepted, [row.offerId]);
		const next = await hold(t, link, accepted);
		runAs(u, () => chatStore.renameChat(row.chatId, "PRIVATE_local"));
		await action(u, { op: "stop", peerId: link.peerId, offerId: row.offerId });
		await changed(next.response, originId, [], accepted);
	} finally { release(); }
});

test("watch timeout and abort return no data or status writes; a revoked waiter cannot receive a stale reply", async t => {
	const u = user(), { link, cursor } = await pairedHost(u, "topic");
	const before = statSync(u.registry, { bigint: true });
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const scheduled = t.mock.method(globalThis, "setTimeout"), cleared = t.mock.method(globalThis, "clearTimeout");
	const first = await hold(t, link, cursor);
	t.mock.timers.tick(24_999);
	await refused(poll(link, cursor), 409, "sync_busy");
	t.mock.timers.tick(1);
	await empty(first.response);
	const disconnected = await hold(t, link, cursor);
	disconnected.abort();
	await empty(disconnected.response);
	const revoked = await hold(t, link, cursor);
	const idle = statSync(u.registry, { bigint: true });
	assert.equal(idle.ino, before.ino);
	assert.equal(idle.mtimeNs, before.mtimeNs);
	await action(u, { op: "remove", peerId: link.peerId });
	await refused(revoked.response, 401, "unauthorized");
	await unread(post(watch(link, cursor), auth(link)));
	assert.deepEqual(scheduled.mock.calls.map(c => c.arguments[1]), [25_000, 25_000, 25_000]);
	for (const timer of scheduled.mock.calls) assert.ok(cleared.mock.calls.some(c => c.arguments[0] === timer.result));
	scheduled.mock.restore();
	cleared.mock.restore();
});

test("pending watch rechecks the persisted host pin, connector pin and bearer before sending an edit", async t => {
	for (const pin of ["host", "connector", "token"] as const) {
		const u = user(), { link, cursor } = await pairedHost(u, "lesson");
		const held = await hold(t, link, cursor);
		if (pin === "host") writeFileSync(join(u.data, ".learning-archives", "origin.json"), JSON.stringify({ originId: randomUUID() }));
		else {
			const registry = JSON.parse(readFileSync(u.registry, "utf8"));
			if (pin === "connector") registry.peers[0].remoteOriginId = randomUUID();
			else registry.peers[0].tokenHash = digest(randomUUID());
			writeFileSync(u.registry, JSON.stringify(registry));
		}
		runAs(u, () => chatStore.renameChat("lesson", "PRIVATE_after_replacement"));
		if (pin === "token") await refused(held.response, 401, "unauthorized");
		else await refused(held.response, 409, "origin_mismatch");
	}
});

test("a grant retains 256 unique offer hints, then falls back to full reconciliation", async () => {
	const { signalWatch } = watches;
	const u = user(), link = await issue(u), owner = runAs(u, workspaceOwner);
	const offers = Array.from({ length: 257 }, (_, i) => invitation(`bulk-${i}`));
	for (const row of offers) save(u, row.chatId);
	await action(u, { op: "autoAccept", peerId: link.peerId, autoAccept: "all" });
	const { originId, accepted } = await exchange(link, { offers });
	assert.equal(accepted.length, 257);
	const cursor = await changed(poll(link), originId, null);
	const ids = accepted.slice(0, 256);
	signalWatch(owner, link.peerId, new Set(ids));
	signalWatch(owner, link.peerId, new Set([ids[0]!]));
	const bounded = await changed(poll(link, cursor), originId, ids, cursor);
	signalWatch(owner, link.peerId, new Set([accepted[256]!]));
	await changed(poll(link, cursor), originId, null, bounded);
});

test("only exact hosted POST has a machine gate; no IdP, session fallback or ambient identity", async () => {
	const u = user(), link = await issue(u);
	const forged = { cookie: "lh_session=good", "x-lh-workspace": "stale", "x-lh-user": "other", "x-lh-user-email": "other@example.invalid", "x-lh-user-name": "Other" };
	let verifications = 0;
	setSessionVerifierForTests(async () => { verifications++; throw Error("offline"); });
	for (const headers of [auth(link), { ...auth(link), ...forged }]) {
		const gate = await proxy(new NextRequest(origin + path, { method: "POST", headers }));
		assert.equal(gate.headers.get("x-middleware-next"), "1");
		assert.ok(gate.headers.get("x-middleware-request-authorization") === headers.authorization);
		for (const key of [...USER_HEADERS, "cookie", "x-lh-workspace"]) assert.ok(!gate.headers.has(`x-middleware-request-${key}`));
		await json(POST(post(envelope(link), headers)));
	}
	setSessionVerifierForTests(async () => { verifications++; return { sub: u.sub, exp: 9999999999 }; });
	const bearer = auth(link).authorization;
	for (const values of [[], ["Basic abc"], [bearer.slice(0, -1)], [bearer + "x"], [bearer, bearer]]) {
		const headers = new Headers({ cookie: "lh_session=good" });
		for (const value of values) headers.append("authorization", value);
		await refused(Promise.resolve(proxy(new NextRequest(origin + path, { method: "POST", headers }))), 401, "unauthorized");
		await unread(post("{", headers));
	}
	await unread(post("{", { ...forged, authorization: `Bearer lhs1_${randomBytes(32).toString("base64url")}` }));
	assert.equal(verifications, 0);
	for (const [method, url] of [["GET", path], ["PUT", path], ["POST", path + "/"], ["POST", path + "-other"],
		["GET", control], ["POST", control], ["GET", "/api/chats"], ["POST", "/api/learning-archives/export"]] as const) {
		const res = await proxy(new NextRequest(origin + url, { method, headers: auth(link) }));
		checked(res, 401);
		const text = await res.text();
		contained(text);
		assert.deepEqual(JSON.parse(text), { error: NOT_SIGNED_IN });
	}
	for (const url of [path + "?owner=other", path + "/", control]) await unread(post("{", auth(link), url), 404, "not_found");
	await unread(new Request(origin + path, { method: "PUT", headers: auth(link), body: "{" }), 404, "not_found");
	const session = { cookie: "lh_session=good", "x-lh-workspace": runAs(u, currentWorkspaceBinding)! };
	const signed = await proxy(new NextRequest(origin + control, { headers: { ...session, "x-lh-user": "other" } }));
	assert.equal(signed.headers.get("x-middleware-request-x-lh-user"), u.sub);
	const stale = await proxy(new NextRequest(origin + control, { headers: { ...session, "x-lh-workspace": "wrong" } }));
	assert.equal(stale.status, 401);
});

test("proxy and both handlers independently reject cross-site writes before parsing", async () => {
	const u = user(), link = await issue(u);
	for (const [name, value] of [["origin", "https://foreign.invalid"], ["sec-fetch-site", "cross-site"]] as const) {
		const headers = { ...auth(link), [name]: value };
		for (const url of [control, path]) {
			const gate = await proxy(new NextRequest(origin + url, { method: "POST", headers }));
			checked(gate, 403);
		}
		await unread(post("{", headers), 403, "forbidden");
		const req = post("{", headers, control);
		await refused(as(u, () => manage(req)), 403, "forbidden");
		assert.equal(req.bodyUsed, false);
	}
});

test("plain web and trusted desktop may manage connectors but cannot issue or receive grants", async () => {
	const link = await issue(user());
	delete process.env.LH_OIDC_ISSUER;
	for (const desktop of [false, true]) {
		const headers: Record<string, string> = { origin };
		if (desktop) {
			process.env.LH_DESKTOP_SERVER = "1";
			headers["x-learnharness-desktop"] = process.env.LH_DESKTOP_API_SECRET = randomBytes(32).toString("hex");
			for (const url of [control, path]) assert.equal((await proxy(new NextRequest(origin + url, { method: "POST", headers: auth(link) }))).status, 403);
			await refused(GET(new Request(origin + control)), 403, "forbidden");
		}
		assert.deepEqual(await json(GET(new Request(origin + control, { headers }))), { canHost: false, peers: [] });
		await refused(manage(post({ op: "issue", name: "Host", allow: "both" }, headers, control)), 403, "forbidden");
		await unread(post(envelope(link), { ...headers, ...auth(link) }), 404, "not_found");
	}
});

test("boot restores a scoped grant without login; corrupt owners stay isolated and disk revocation takes effect immediately", async () => {
	const good = user(`subject:../${randomUUID()}`), bad = user();
	const link = { peerId: randomUUID(), originId: randomUUID(), token: `lhs1_${randomBytes(32).toString("base64url")}` };
	const hostId = randomUUID(), ambiguous = { ...link, token: `lhs1_${randomBytes(32).toString("base64url")}` };
	for (const u of [good, bad, user(), user()]) {
		mkdirSync(join(u.data, ".learning-archives"));
		const originId = u === good ? hostId : randomUUID();
		writeFileSync(join(u.data, ".learning-archives", "origin.json"), JSON.stringify({ originId }), { mode: 0o600 });
		const tokenHash = digest(u === good ? link.token : ambiguous.token);
		privateValues.add(tokenHash);
		const grant = { id: u === good ? link.peerId : randomUUID(), role: "host", name: "Restored", allow: "pull", tokenHash, remoteOriginId: link.originId, shares: [] };
		writeFileSync(u.registry, u === bad ? "{PRIVATE_corrupt" : JSON.stringify({ version: 1, peers: [grant] }), { mode: 0o600 });
	}
	save(bad, "unaffected");
	await initializeSessionSync();
	await unread(post("{", auth(ambiguous)));
	assert.deepEqual(await exchange(link), { ...envelope(link), originId: hostId, allow: "pull" });
	await refused(browser(bad, { op: "issue", name: "Other", allow: "pull" }), 422, "invalid_archive");
	assert.equal(readFileSync(bad.registry, "utf8"), "{PRIVATE_corrupt");
	const ordinary = await as(bad, () => listChats());
	assert.equal(ordinary.status, 200);
	assert.equal((await ordinary.json()).chats[0].id, "unaffected");
	const alias = join(good.data, "alias.json");
	symlinkSync(good.registry, alias);
	for (const file of [alias, good.registry]) assert.throws(() => runAs(good, () => resolveSourcePath(file)), /protected location/i);
	writeFileSync(good.registry, JSON.stringify({ version: 1, peers: [] }));
	await unread(post("{", auth(link)));
});

test("identical chat IDs are grant-local even with forged owner headers; consent gates bytes and revocation", async () => {
	const a = user(`org:${randomUUID()}/a`), b = user();
	const left = await issue(a), right = await issue(b), sibling = await issue(a, "both", "Second");
	const id = "same-chat";
	save(a, id, "Alpha"); save(b, id, "Beta"); save(a, "unselected", "PRIVATE_not_offered");
	for (const [u, link] of [[a, left], [b, right]] as const) await action(u, { op: "offer", peerId: link.peerId, chatIds: [id] });
	const forged = { ...auth(left), "x-lh-user": b.sub, "x-lh-workspace": runAs(b, currentWorkspaceBinding)!, cookie: "lh_session=other" };
	const leftReply = await json<Exchange>(POST(post(envelope(left), forged)));
	const rightReply = await exchange(right);
	const { offerId } = leftReply.offers[0]!;
	assert.deepEqual(leftReply, { ...envelope(left), originId: leftReply.originId, allow: "both",
		offers: [{ offerId, chatId: id, identity: branchKey(chat(id)), title: "Alpha" }] });
	assert.deepEqual(rightReply.offers.map(row => row.title), ["Beta"]);
	assert.deepEqual((await exchange(sibling)).offers, []);
	await refused(browser(b, { op: "remove", peerId: left.peerId }), 404, "not_found");
	await refused(browser(a, { op: "accept", peerId: left.peerId, offerId, present: true }), 403, "forbidden");
	await refused(pull(left, offerId), 404, "not_found");
	await unread(chunk(left, offerId), 404, "not_found");
	await exchange(left, { accepted: [offerId] });
	for (const other of [right, sibling]) {
		await refused(send(other, { accepted: [offerId] }), 400, "invalid_body");
		await refused(pull(other, offerId), 404, "not_found");
		await unread(chunk(other, offerId), 404, "not_found");
	}
	const response = await pull(left, offerId);
	checked(response, 200);
	assert.equal(response.headers.get("content-type"), "application/zip");
	const dir = mkdtempSync(join(root, "wire-")), file = join(dir, "session.zip");
	writeFileSync(file, new Uint8Array(await response.arrayBuffer()));
	const snapshot = await readArchive(file, dir, new AbortController().signal);
	contained(JSON.stringify(snapshot.manifest));
	assert.equal(snapshot.manifest.originId, leftReply.originId);
	assert.deepEqual(snapshot.records.filter(r => r.kind === "chat").map(r => r.id), [id]);
	for (const record of snapshot.records) {
		const data = readFileSync(record.file, "utf8");
		contained(data);
		if (record.kind === "chat") assert.equal(JSON.parse(data).title, "Alpha");
	}
	const status = (await action(a)).peers.find(p => p.id === left.peerId)!;
	assert.deepEqual(status.shares, [{ offerId, chatId: id, title: "Alpha", source: "host", present: true, state: "accepted" }]);
	await action(a, { op: "remove", peerId: left.peerId });
	await unread(post("{", auth(left)));
	await unread(chunk(left, offerId));
	assert.deepEqual(await exchange(right), rightReply);
	assert.deepEqual((await action(a)).peers.map(p => p.id), [sibling.peerId]);
});

test("controls validate exact operations, unique selections and immutable grant directions", async () => {
	const u = user(), incoming = await issue(u, "push"), outgoing = await issue(u, "pull", "Reader");
	const peerId = outgoing.peerId;
	save(u, "alpha");
	for (const body of [
		{ op: "issue", name: " ", allow: "both" }, { op: "issue", name: "a".repeat(81), allow: "both" },
		{ op: "issue", name: "Bad", allow: "off" }, { op: "remove", peerId, owner: "PRIVATE_owner" },
		{ op: "autoOffer", peerId, enabled: "false" }, { op: "autoOffer", peerId, enabled: true, chatIds: [] },
		{ op: "autoAccept", peerId, autoAccept: true }, { op: "autoAccept", peerId, autoAccept: "all", offerId: randomUUID() },
		{ op: "offer", peerId, chatIds: ["alpha"], scope: "workspace" }, { op: "remove", peerId, remoteOriginId: randomUUID() },
		{ op: "accept", peerId, offerId: randomUUID(), present: "false" }, '{"op":"issue","op":"issue","name":"Bad","allow":"both"}',
		...[[], ["../bad"], ["alpha", "alpha"]].map(chatIds => ({ op: "offer", peerId, chatIds })),
	]) await refused(browser(u, body), 400, "invalid_body");
	await refused(browser(u, { op: "offer", peerId, chatIds: ["alpha", "missing"] }), 404, "not_found");
	await refused(browser(u, { op: "offer", peerId: incoming.peerId, chatIds: ["alpha"] }), 403, "forbidden");
	await refused(browser(u, { op: "autoOffer", peerId: incoming.peerId, enabled: true }), 403, "forbidden");
	await refused(browser(u, { op: "autoAccept", peerId, autoAccept: "all" }), 403, "forbidden");
	await refused(browser(u, { op: "run", peerId, direction: "pull" }), 403, "forbidden");
	await refused(browser(u, { op: "automatic", peerId, automatic: "off" }), 403, "forbidden");
	assert.deepEqual((await action(u)).peers.map(p => p.shares), [[], []]);
	const remote = invitation("remote");
	await refused(send(outgoing, { offers: [remote] }), 403, "forbidden");
	await exchange(incoming, { offers: [remote] });
	await action(u, { op: "accept", peerId: incoming.peerId, offerId: remote.offerId, present: false });
	await refused(pull(incoming, remote.offerId), 403, "forbidden");
	await action(u, { op: "offer", peerId, chatIds: ["alpha"] });
	const { offerId } = (await exchange(outgoing)).offers[0]!;
	await exchange(outgoing, { accepted: [offerId] });
	await unread(chunk(outgoing, offerId), 403, "forbidden");
});

test("malformed or partial envelopes never pin an origin or publish a prefix of decisions", async () => {
	const u = user(), link = await issue(u);
	const row = invitation("first"), other = invitation("other"), delivery = randomUUID();
	const first = envelope(link, { offers: [row] });
	const ack = { offerId: row.offerId, received: delivery };
	for (const body of [
		{ ...first, v: 2 }, { ...first, op: "delete" }, { ...first, originId: "../bad" }, { ...first, allow: "both" },
		{ ...first, owner: "PRIVATE_owner" }, { ...first, acks: undefined }, { ...first, accepted: {} },
		{ ...first, accepted: [row.offerId] }, { ...first, accepted: [other.offerId] }, { ...first, acks: [ack, ack] },
		{ ...first, closed: [{ offerId: other.offerId, reason: "delete" }] }, { ...first, offers: [row, row] },
		{ ...first, offers: [row, { ...other, chatId: row.chatId }] }, { ...first, offers: [row, { ...other, chatId: "../bad" }] },
		{ ...first, offers: [row, { ...other, identity: "A".repeat(64) }] }, { ...first, offers: [row, { ...other, title: null }] },
		{ ...first, offers: [row, { ...other, records: [] }] }, { ...first, acks: [{ ...ack, received: "later" }] },
		{ v: 1, op: "pull", originId: link.originId, offerId: row.offerId, chatId: row.chatId },
		JSON.stringify(first).replace('"v":1', '"v":1,"\\u0076":1'), JSON.stringify(first).slice(0, -1),
	]) await refused(POST(post(body, auth(link))), 400, "invalid_body");
	await refused(POST(post(first, { ...auth(link), "content-type": "text/plain" })), 400, "invalid_body");
	await refused(POST(post(JSON.stringify(first) + " ".repeat(4 * 1024 * 1024), auth(link))), 413, "archive_limit");
	assert.deepEqual((await action(u)).peers[0]!.shares, []);
	const local = JSON.parse(readFileSync(join(u.data, ".learning-archives", "origin.json"), "utf8")).originId;
	await refused(send(link, { originId: local }), 409, "origin_mismatch");
	const paired = { ...link, originId: randomUUID() };
	await exchange(paired, { offers: [row] });
	await refused(send(link, { offers: [other] }), 409, "origin_mismatch");
	await refused(send(paired, { accepted: [row.offerId] }), 403, "forbidden");
	for (const mutation of [{ title: "changed" }, { chatId: "changed" }, { identity: digest("changed") }]) {
		await refused(send(paired, { offers: [other, { ...row, ...mutation }] }), 400, "invalid_body");
	}
	await refused(send(paired, { closed: [{ offerId: row.offerId, reason: "stopped" }], accepted: [other.offerId] }), 400, "invalid_body");
	assert.deepEqual((await action(u)).peers[0]!.shares, [{ offerId: row.offerId, chatId: row.chatId, title: row.title, source: "connector", state: "offered", present: false }]);
});

test("host auto-accept handles pending and future invitations only on its link, with separate consent for local copies", async () => {
	const u = user(), link = await issue(u), other = await issue(u, "push", "Other");
	const { peerId } = link;
	const policy = async (autoAccept: "off" | "new" | "all") =>
		(await action(u, { op: "autoAccept", peerId, autoAccept })).peers[0]!;
	const fresh = invitation("fresh"), existing = invitation("existing"), mismatch = invitation("mismatch");
	const outgoing = "outgoing";
	save(u, outgoing);
	await action(u, { op: "offer", peerId, chatIds: [outgoing] });
	const pending = await exchange(link, { offers: [fresh, existing, mismatch] });
	assert.deepEqual(pending.accepted, []);
	// Changes after the UI read must be rechecked before enabling the policy.
	save(u, existing.chatId);
	writeFileSync(join(u.chats, "mismatch.json"), JSON.stringify({ ...chat("mismatch"), kind: "practice" }));
	const enabled = await policy("new");
	assert.equal(enabled.autoAccept, "new");
	assert.deepEqual(enabled.shares.map(s => [s.chatId, s.state, s.present]), [
		[outgoing, "offered", true], [fresh.chatId, "accepted", false],
		[existing.chatId, "offered", true], [mismatch.chatId, "conflict", false],
	]);
	const next = invitation("next");
	const reply = await exchange(link, { offers: [next] });
	assert.deepEqual(reply.accepted, [fresh.offerId, next.offerId]);
	assert.deepEqual(reply.offers, pending.offers);
	assert.ok(!("autoAccept" in reply));
	assert.deepEqual((await exchange(other, { offers: [next] })).accepted, []);
	await refused(pull(link, existing.offerId), 404, "not_found");
	await policy("all");
	const another = invitation("another");
	save(u, another.chatId);
	const accepted = [fresh.offerId, existing.offerId, next.offerId, another.offerId];
	assert.deepEqual((await exchange(link, { offers: [another] })).accepted, accepted);
	assert.equal((await action(u)).peers[0]!.autoAccept, "all");
	await policy("off");
	const later = invitation("later");
	assert.deepEqual((await exchange(link, { offers: [later] })).accepted, accepted);
	await action(u, { op: "stop", peerId, offerId: later.offerId });
	await action(u, { op: "stop", peerId, offerId: next.offerId });
	await policy("all");
	const renewed = [invitation(later.chatId), invitation(next.chatId)];
	const retry = await exchange(link, { offers: renewed });
	assert.deepEqual(retry.accepted, accepted.filter(id => id !== next.offerId));
	await action(u, { op: "accept", peerId, offerId: renewed[0]!.offerId, present: false });
	assert.ok((await exchange(link)).accepted.includes(renewed[0]!.offerId));
});

test("automatic host offers include current and future sessions only on the chosen link, without reopening decisions", async () => {
	const u = user(), link = await issue(u), sibling = await issue(u, "pull", "Other");
	const { peerId } = link;
	const toggle = (enabled: boolean) => action(u, { op: "autoOffer", peerId, enabled });
	save(u, "first"); save(u, "second");
	await action(u, { op: "offer", peerId, chatIds: ["first"] });
	const initial = (await toggle(true)).peers[0]!;
	assert.equal(initial.autoOffer, true);
	assert.deepEqual(initial.shares.map(s => s.chatId), ["first", "second"]);
	const [first, second] = initial.shares;
	assert.deepEqual((await exchange(link)).offers.map(o => o.offerId), [first!.offerId, second!.offerId]);
	await refused(pull(link, second!.offerId), 404, "not_found");
	await action(u, { op: "stop", peerId, offerId: first!.offerId });
	save(u, "next"); save(u, "incoming");
	const incoming = invitation("incoming");
	const response = await exchange(link, { offers: [incoming], closed: [{ offerId: second!.offerId, reason: "stopped" }] });
	assert.deepEqual(response.offers.map(o => o.chatId), ["next"]);
	assert.deepEqual(response.accepted, []);
	assert.ok(!("autoOffer" in response));
	assert.deepEqual((await exchange(link)).offers, response.offers);
	assert.deepEqual((await exchange(sibling)).offers, []);
	const next = response.offers[0]!;
	await exchange(link, { accepted: [next.offerId] });
	await toggle(false);
	save(u, "later");
	assert.deepEqual((await exchange(link)).offers, response.offers);
	const again = (await toggle(true)).peers[0]!;
	assert.deepEqual(again.shares.map(s => [s.chatId, s.state]), [
		["first", "stopped"], ["second", "stopped"], ["incoming", "offered"], ["next", "accepted"], ["later", "offered"],
	]);
	await action(u, { op: "offer", peerId, chatIds: ["first"] });
	const reopened = (await exchange(link)).offers.find(s => s.chatId === "first");
	assert.ok(reopened && reopened.offerId !== first!.offerId);
});

test("simultaneous offers conflict on both IDs; terminal decisions dominate retries and require fresh consent", async () => {
	const u = user(), link = await issue(u), { peerId } = link;
	const remote = invitation("topic", "remote title");
	await action(u, { op: "autoAccept", peerId, autoAccept: "all" });
	save(u, "topic", "host title");
	const offer = { op: "offer", peerId, chatIds: ["topic"] };
	await action(u, offer);
	const local = (await exchange(link)).offers[0]!;
	await refused(send(link, { offers: [local] }), 400, "invalid_body");
	const conflict = await exchange(link, { offers: [remote] });
	const ids = [local.offerId, remote.offerId];
	assert.deepEqual(new Set(conflict.closed), new Set(ids.map(offerId => ({ offerId, reason: "conflict" }))));
	assert.deepEqual(conflict.offers, []);
	assert.deepEqual(conflict.accepted, []);
	await action(u, { op: "autoOffer", peerId, enabled: true });
	assert.deepEqual(await exchange(link, { closed: ids.map(offerId => ({ offerId, reason: "stopped" })) }), conflict);
	assert.deepEqual(await exchange(link, { offers: [remote], accepted: [local.offerId] }), conflict);
	await action(u, offer);
	const again = (await exchange(link)).offers[0]!;
	assert.ok(!ids.includes(again.offerId));
	await refused(pull(link, again.offerId), 404, "not_found");
	await action(u, { op: "stop", peerId, offerId: again.offerId });
	const stopped = await exchange(link, { accepted: [again.offerId] });
	assert.deepEqual(stopped.offers, []);
	assert.equal(stopped.closed.find(row => row.offerId === again.offerId)?.reason, "stopped");
	const escalated = await exchange(link, { closed: [{ offerId: again.offerId, reason: "conflict" }] });
	assert.equal(escalated.closed.find(row => row.offerId === again.offerId)?.reason, "conflict");
	assert.equal(JSON.parse(readFileSync(join(u.chats, "topic.json"), "utf8")).title, "host title");
});

test("incoming consent rechecks a newly present copy and never approves another incarnation", async () => {
	const u = user(), link = await issue(u), { peerId } = link;
	const incoming = invitation("topic", "<img src=x>");
	await exchange(link, { offers: [incoming] });
	const accept = { op: "accept", peerId, offerId: incoming.offerId };
	save(u, incoming.chatId);
	await refused(browser(u, { ...accept, present: false }), 409, "selection_stale");
	const [share] = (await action(u)).peers[0]!.shares;
	assert.ok(share?.present && share.state === "offered" && share.title === incoming.title);
	assert.deepEqual((await exchange(link)).accepted, []);
	await action(u, { ...accept, present: true });
	assert.deepEqual((await exchange(link)).accepted, [incoming.offerId]);
	const replacement = { ...chat(incoming.chatId), createdAt: "2026-01-01T00:00:00.000Z" };
	writeFileSync(join(u.chats, `${incoming.chatId}.json`), JSON.stringify(replacement));
	const result = await exchange(link, { offers: [incoming] });
	assert.deepEqual(result.accepted, []);
	assert.deepEqual(result.closed, [{ offerId: incoming.offerId, reason: "conflict" }]);
	await refused(browser(u, { ...accept, present: true }), 409, "selection_stale");
});
