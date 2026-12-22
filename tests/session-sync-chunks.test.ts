import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";

// Config and the route barrel capture paths on import; load them inside tests only after isolating both roots.
const root = mkdtempSync(join(tmpdir(), "lh-sync-chunks-"));
process.env.LH_DATA_DIR = root;
process.env.LH_AUTH_FILE = join(root, "auth.json");
writeFileSync(process.env.LH_AUTH_FILE, "{}");
process.env.LH_OIDC_ISSUER = "https://issuer.invalid/chunks";
process.env.LH_OIDC_CLIENT_ID = "chunk-tests";
delete process.env.LH_DESKTOP_SERVER;
delete process.env.LH_DESKTOP_API_SECRET;
delete process.env.LH_OIDC_STATE_KEY;
const originalFetch = globalThis.fetch;
let requests = 0;
globalThis.fetch = async () => { requests++; throw Error("Unexpected network request"); };
after(() => {
	globalThis.fetch = originalFetch;
	rmSync(root, { recursive: true, force: true });
	assert.equal(requests, 0);
});

const chunk = 4 * 1024 * 1024;
const origin = "https://host.invalid";
interface PushResult { status: number; body: Record<string, unknown> }

async function fixture(t: TestContext, large = false) {
	const { POST } = await import("../app/api/session-sync/route.ts");
	const { runAs } = await import("../src/server/request-user.ts");
	const { userPaths } = await import("../config.ts");
	const { newUserMessage } = await import("../src/core/native-messages.ts");
	const { subscribe } = await import("../src/core/event-bus.ts");
	const { ensureSyncOrigin } = await import("../src/server/learning-archives/origin.ts");
	const { freeze } = await import("../src/server/session-sync/archive.ts");
	const { chatInfo, issue, localOrigin, peers, remove, stop, update } = await import("../src/server/session-sync/state.ts");
	const host = { sub: randomUUID() }, sender = { sub: randomUUID() };
	const paths = runAs(host, userPaths);
	writeFileSync(paths.authFile, "{}");
	const token = await runAs(host, () => issue("Sender", "push"));
	const hostOrigin = await runAs(host, localOrigin);
	const chatId = randomUUID(), offerId = randomUUID();
	const { originId, deliveryId, revision, bytes, share } = await runAs(sender, async () => {
		const src = userPaths();
		writeFileSync(src.authFile, "{}");
		mkdirSync(src.chats, { recursive: true });
		// Deterministic incompressible input gives a real deflated ZIP with a short second chunk.
		const text = large ? createHash("shake256", { outputLength: chunk + 1024 }).update("lesson").digest("base64") : "Teach me";
		const at = "2026-01-01T00:00:00.000Z";
		writeFileSync(join(src.chats, `${chatId}.json`), JSON.stringify({
			id: chatId, title: "Chunked lesson", createdAt: at, updatedAt: at, messages: [newUserMessage(text)],
		}));
		const originId = await ensureSyncOrigin(), peerId = randomUUID();
		const info = await chatInfo(chatId);
		assert.ok(info);
		const share = { ...info, chatId, offerId, state: "accepted", source: "connector" } as const;
		await update(list => list.push({ id: peerId, name: "Host", role: "connector", allow: "push", origin, token,
			remoteOriginId: hostOrigin, automatic: "off", shares: [{ ...share, present: true }] }));
		const frozen = await freeze({ peerId, offerId, originId: hostOrigin }, new AbortController().signal);
		assert.ok(frozen);
		try {
			return { originId, deliveryId: frozen.deliveryId, revision: frozen.revision, bytes: readFileSync(frozen.file), share };
		} finally { await frozen.dispose(); }
	});
	const peerId = await runAs(host, () => update(([peer]) => {
		assert.ok(peer);
		peer.remoteOriginId = originId;
		peer.shares.push({ ...share, present: false });
		return peer.id;
	}));
	let publications = 0;
	t.after(runAs(host, () => subscribe(event => { if (event.type === "workspace-imported") publications++; })));
	const chat = join(paths.chats, `${chatId}.json`);
	const staging = join(paths.data, ".learning-archives", "staging");
	const stages = () => existsSync(staging) ? readdirSync(staging) : [];
	async function push(body: BodyInit = bytes, extra: Record<string, string> = {}, signal?: AbortSignal): Promise<PushResult> {
		const headers = {
			authorization: `Bearer ${token}`, "content-type": "application/octet-stream", "x-lh-sync": "1",
			"x-lh-origin": originId, "x-lh-offer": offerId, "x-lh-delivery": deliveryId, "x-lh-revision": revision,
			"x-lh-size": String(bytes.length), "x-lh-offset": "0", ...extra,
		};
		const res = await POST(new Request(`${origin}/api/session-sync`, { method: "POST", body, headers, signal, duplex: "half" } as RequestInit));
		const raw = await res.text();
		assert.ok(!raw.includes(token) && !raw.includes(host.sub) && !raw.includes(root));
		return { status: res.status, body: JSON.parse(raw) };
	}
	async function unpublished() {
		assert.equal(publications, 0);
		assert.equal(existsSync(chat), false);
		assert.equal((await runAs(host, peers))[0]?.shares[0]?.received, undefined);
	}
	return { push, host, bytes, chat, staging, stages, deliveryId, unpublished, publications: () => publications,
		stop: () => runAs(host, () => stop(peerId, offerId)), revoke: () => runAs(host, () => remove(peerId)) };
}

async function refused(request: Promise<PushResult>, status: number, code: string, nextOffset?: number) {
	const res = await request;
	assert.equal(res.status, status);
	assert.equal(res.body.code, code);
	assert.equal(typeof res.body.error, "string");
	assert.deepEqual(res.body, { code, error: res.body.error, ...(nextOffset !== undefined && { nextOffset }) });
}

test("a 4 MiB push and tail publish once, independently of a same-owner browser upload", async t => {
	const f = await fixture(t, true);
	const { setRequestUserForTests } = await import("../src/server/request-user.ts");
	const { POST: start } = await import("../app/api/learning-archives/uploads/route.ts");
	const { GET, PUT, DELETE } = await import("../app/api/learning-archives/uploads/[id]/route.ts");
	const uploads = `${origin}/api/learning-archives/uploads`;
	const context = (id: string) => ({ params: Promise.resolve({ id }) });
	assert.ok(f.bytes.length > chunk && f.bytes.length < 2 * chunk);
	const first = f.bytes.subarray(0, chunk), tail = f.bytes.subarray(chunk);
	const offset = { "x-lh-offset": String(chunk) };
	await refused(f.push(tail, offset), 409, "upload_offset", 0);
	assert.deepEqual(await f.push(first), { status: 200, body: { nextOffset: chunk } });
	await f.unpublished();
	const [stage] = f.stages();
	assert.ok(stage);
	setRequestUserForTests(f.host);
	t.after(() => setRequestUserForTests(undefined));
	assert.equal((await GET(new Request(`${uploads}/${stage}`), context(stage))).status, 404);
	const res = await start(new Request(uploads, { method: "POST", headers: { "content-type": "application/json" }, body: '{"size":3}' }));
	assert.equal(res.status, 200);
	const { uploadId } = await res.json();
	const url = `${uploads}/${uploadId}`, ctx = context(uploadId);
	const put = await PUT(new Request(`${url}?offset=0`, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: "abc" }), ctx);
	assert.equal(put.status, 200);
	await refused(f.push(first), 409, "upload_offset", chunk);
	await refused(f.push(tail, { "x-lh-offset": String(chunk - 1) }), 409, "upload_offset", chunk);
	await refused(f.push(tail, { ...offset, "x-lh-size": String(f.bytes.length + 1) }), 409, "upload_offset", chunk);
	await refused(f.push(tail, { ...offset, "x-lh-revision": "0".repeat(64) }), 409, "upload_offset", chunk);
	await refused(f.push(tail, { ...offset, "x-lh-origin": randomUUID() }), 409, "origin_mismatch");
	await refused(f.push(tail, { ...offset, "x-lh-delivery": randomUUID() }), 409, "upload_offset", 0);
	await f.unpublished();
	const final = { status: 200, body: { nextOffset: f.bytes.length, received: f.deliveryId } };
	assert.deepEqual(await f.push(tail, offset), final);
	assert.equal(JSON.parse(readFileSync(f.chat, "utf8")).title, "Chunked lesson");
	assert.equal(f.publications(), 1);
	// Re-send the final chunk as if its response was lost, not a whole new archive.
	assert.deepEqual(await f.push(tail, offset), final);
	assert.equal(f.publications(), 1);
	assert.deepEqual(f.stages(), [uploadId]);
	assert.deepEqual(await (await GET(new Request(url), ctx)).json(), { nextOffset: 3 });
	assert.equal((await DELETE(new Request(url, { method: "DELETE" }), ctx)).status, 200);
	assert.deepEqual(f.stages(), []);
});

test("malformed chunk metadata, short bodies, oversize bodies and bad ZIPs cannot publish or strand a stage", async t => {
	const f = await fixture(t);
	for (const [header, value] of [
		["size", "0"], ["size", "1.5"], ["size", "9007199254740992"], ["offset", "-1"], ["offset", "00"],
		["sync", "2"], ["revision", "A".repeat(64)], ["delivery", "invalid"],
	] as const) await refused(f.push(f.bytes, { [`x-lh-${header}`]: value }), 400, "invalid_body");
	await refused(f.push(f.bytes, { "x-lh-size": String(128 * 1024 * 1024 + 1) }), 413, "archive_limit");
	await refused(f.push(f.bytes.subarray(1)), 400, "invalid_body");
	await refused(f.push(f.bytes.subarray(1), { "content-length": String(f.bytes.length) }), 400, "invalid_body");
	await refused(f.push(f.bytes, { "x-lh-size": String(f.bytes.length - 1) }), 413, "archive_limit");
	await refused(f.push(new Uint8Array(f.bytes.length)), 422, "invalid_archive");
	await f.unpublished();
	assert.deepEqual(f.stages(), []);
});

// A zero high-water mark makes pull the barrier: the route has admitted the writer and requested its body.
async function blockedWriter(f: {
	bytes: Uint8Array;
	push(body: BodyInit, extra: Record<string, string>, signal?: AbortSignal): Promise<PushResult>;
}, signal?: AbortSignal) {
	const reading = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
	let cancelled = false;
	const stream = new ReadableStream<Uint8Array>({
		pull(controller) { reading.resolve(controller); }, cancel() { cancelled = true; },
	}, { highWaterMark: 0 });
	const result = f.push(stream, {}, signal);
	const controller = await Promise.race([reading.promise, result.then(() => assert.fail("Writer refused before reading"))]);
	return () => {
		if (!cancelled) { controller.enqueue(f.bytes); controller.close(); }
		return result;
	};
}

test("neither a duplicate writer nor a different delivery can take over a busy grant", async t => {
	const f = await fixture(t);
	const finish = await blockedWriter(f);
	await refused(f.push(), 409, "upload_offset", 0);
	await refused(f.push(f.bytes, { "x-lh-delivery": randomUUID() }), 409, "upload_offset", 0);
	await f.unpublished();
	assert.deepEqual(await finish(), { status: 200, body: { nextOffset: f.bytes.length, received: f.deliveryId } });
	assert.equal(f.publications(), 1);
	assert.deepEqual(f.stages(), []);
});

for (const action of ["stop", "revoke", "disconnect"] as const) {
	test(`${action} during a push fences publication and releases the partial upload`, async t => {
		const f = await fixture(t);
		const client = new AbortController();
		const finish = await blockedWriter(f, client.signal);
		if (action === "disconnect") client.abort();
		else await f[action]();
		assert.ok((await finish()).status >= 400);
		await f.unpublished();
		assert.deepEqual(f.stages(), []);
		if (action === "disconnect") {
			const delivery = randomUUID();
			assert.deepEqual(await f.push(f.bytes, { "x-lh-delivery": delivery }), {
				status: 200, body: { nextOffset: f.bytes.length, received: delivery },
			});
			assert.equal(f.publications(), 1);
		} else if (action === "stop") await refused(f.push(), 404, "not_found");
		else await refused(f.push(), 401, "unauthorized");
	});
}

test("30 minutes idle removes the exact staged upload; its tail cannot resume a fresh delivery", async t => {
	const f = await fixture(t);
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
	const headers = { "x-lh-size": String(chunk + 1) };
	assert.deepEqual(await f.push(new Uint8Array(chunk), headers), { status: 200, body: { nextOffset: chunk } });
	t.mock.timers.tick(30 * 60_000 - 1);
	const [id] = f.stages();
	assert.ok(id);
	// The timer discards asynchronously. Observe directory removal, not a real-time sleep.
	const watcher = watch(f.staging);
	try {
		const removed = once(watcher, "change", { signal: AbortSignal.timeout(3000) });
		t.mock.timers.tick(1);
		const [, name] = await removed;
		assert.equal(name, id);
	} finally { watcher.close(); }
	assert.deepEqual(f.stages(), []);
	await refused(f.push(new Uint8Array(1), { ...headers, "x-lh-offset": String(chunk) }), 409, "upload_offset", 0);
	await f.unpublished();
	const delivery = randomUUID();
	assert.deepEqual(await f.push(f.bytes, { "x-lh-delivery": delivery }), {
		status: 200, body: { nextOffset: f.bytes.length, received: delivery },
	});
	assert.equal(f.publications(), 1);
});
