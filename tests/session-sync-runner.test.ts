import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, on, once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { after, test } from "node:test";
import { NextRequest } from "next/server";
import type { ChatRecord } from "../src/core/contracts/chat.ts";
import type { SyncDirection, SyncStatus } from "../src/core/session-sync.ts";
import type { RequestUser as User } from "../src/core/user-context.ts";
import type { Exchange } from "../src/server/session-sync/protocol.ts";
import { completedWithin } from "./completion.ts";

// Config captures the root on import, and the route barrel initializes stores.
const root = mkdtempSync(join(tmpdir(), "lh-sync-nat-"));
const localRoot = join(root, "local");
mkdirSync(join(localRoot, "chats"), { recursive: true });
process.env.LH_DATA_DIR = join(root, "hosted");
mkdirSync(process.env.LH_DATA_DIR);
process.env.LH_AUTH_FILE = join(process.env.LH_DATA_DIR, "auth.json");
writeFileSync(process.env.LH_AUTH_FILE, "{}");
writeFileSync(join(localRoot, "auth.json"), "{}");
process.env.LH_OIDC_ISSUER = "https://issuer.invalid/sync";
process.env.LH_OIDC_CLIENT_ID = "sync-tests";
delete process.env.LH_OIDC_STATE_KEY;
delete process.env.LH_DESKTOP_SERVER;
delete process.env.LH_DESKTOP_API_SECRET;
const fetch = globalThis.fetch;
let callbacks = 0;
const unexpected = async () => { callbacks++; throw Error("Unexpected host network request"); };
globalThis.fetch = unexpected;
const { safeFetchOverride } = await import("../src/agent/tools/safe-fetch.ts");
safeFetchOverride.current = unexpected;
after(() => {
	globalThis.fetch = fetch;
	delete safeFetchOverride.current;
	rmSync(root, { recursive: true, force: true });
	assert.equal(callbacks, 0, "the hosted installation must not dial the connector or an IdP");
});
const { userPaths } = await import("../config.ts");
const { runAs, setRequestUserForTests } = await import("../src/server/request-user.ts");
const { newUserMessage } = await import("../src/core/native-messages.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { graphStore } = await import("../src/store/graph.ts");
const { branchKey } = await import("../src/server/learning-archives/receipts.ts");
const { locked } = await import("../src/server/session-sync/state.ts");
const { proxy } = await import("../proxy.ts");
const { POST: machine } = await import("../app/api/session-sync/route.ts");
const { GET, POST } = await import("../app/api/session-sync/peers/route.ts");

function owner() {
	const user = { sub: randomUUID() };
	runAs(user, () => writeFileSync(userPaths().authFile, "{}"));
	return user;
}
function localFile(id: string) { return join(localRoot, "chats", `${id}.json`); }
function readLocal(id: string): ChatRecord { return JSON.parse(readFileSync(localFile(id), "utf8")); }
function seed(id: string, title: string) {
	const at = "2026-01-01T00:00:00.000Z";
	const chat = { id, title, createdAt: at, updatedAt: at, messages: [newUserMessage(`private transcript ${id}`)] };
	writeFileSync(localFile(id), JSON.stringify(chat));
	return chat;
}
function peer(status: SyncStatus, name: string) {
	const match = status.peers.find(p => p.name === name);
	assert.ok(match);
	return match;
}

// Send syntactically valid transfers using the pinned connector origin. Consent
// and grant direction must be checked before parsing the one-byte non-archive.
async function denied(origin: string, token: string, originId: string, offerId: string, op: "pull" | "push", status: 403 | 404) {
	const headers = new Headers({ authorization: `Bearer ${token}`, "content-type": "application/json" });
	if (op === "push") {
		for (const [key, value] of Object.entries({ Sync: "1", Origin: originId, Offer: offerId, Delivery: randomUUID(),
			Revision: "0".repeat(64), Size: "1", Offset: "0" })) headers.set(`X-LH-${key}`, value);
		headers.set("content-type", "application/octet-stream");
	}
	const response = await machine(new Request(`${origin}/api/session-sync`, { method: "POST", headers,
		body: op === "push" ? new Uint8Array(1) : JSON.stringify({ v: 1, op, originId, offerId }),
	}));
	assert.equal(response.status, status);
	assert.equal((await response.json()).code, status === 403 ? "forbidden" : "not_found");
}

test("an outbound-only connector exchanges consent and selected native histories independently with two hosts", async t => {
	const alpha = owner(), beta = owner();
	const a = seed("A", "Alpha only"), b = seed("B", "Beta invitation");
	seed("C", "Never offered");
	const grants = new Map<string, string>();
	const sent = new Map<string, Exchange>(), replies = new Map<string, Exchange>();
	const archives: string[] = [];
	const wire = new EventEmitter();
	const inflight = new Set<Promise<void>>();
	let automaticName: string | undefined;
	let waiting = false;
	let loseFinalAck = false;
	let requests = 0;
	async function relay(req: IncomingMessage, res: ServerResponse) {
		requests++;
		const name = grants.get(req.headers.authorization ?? "");
		assert.ok(name && req.method === "POST" && req.url === "/api/session-sync");
		if (automaticName) assert.equal(name, automaticName, "an unrelated Off connector dialled during automatic sync");
		assert.ok(!req.headers.cookie && !req.headers["x-lh-workspace"] && !req.headers["x-lh-user"]);
		const socket = new AbortController();
		res.once("close", () => { if (!res.writableFinished) socket.abort(); });
		const bytes = await buffer(req);
		const headers = new Headers();
		for (const [key, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(key, value);
		const request = new NextRequest(origin + req.url, { method: "POST", headers, body: new Uint8Array(bytes), signal: socket.signal });
		const gate = await proxy(request);
		assert.equal(gate.headers.get("x-middleware-next"), "1");
		assert.ok(gate.headers.get("x-middleware-request-authorization") === req.headers.authorization);
		const push = headers.get("content-type") === "application/octet-stream";
		if (push) archives.push(`${name}:push`);
		else assert.ok(!bytes.includes("lhs1_") && !bytes.includes("private transcript") && !bytes.includes("Never offered"));
		const control = push ? undefined : JSON.parse(bytes.toString());
		if (control?.op === "watch" && control.cursor) {
			// As in the route fixture, an abort listener after JSON consumption
			// identifies an admitted long poll, not an immediate stale cursor reply.
			const attach = request.signal.addEventListener.bind(request.signal);
			t.mock.method(request.signal, "addEventListener", (...args: Parameters<AbortSignal["addEventListener"]>) => {
				attach(...args);
				if (args[0] === "abort" && request.bodyUsed && !request.body?.locked) {
					waiting = true;
					wire.emit("renewal");
				}
			});
		}
		// Next hands routes a proxied request, which Request's constructor cannot clone.
		const response = await machine(new Proxy(request, { get(target, key) {
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		} }));
		if (control?.op === "watch") waiting = false;
		if (socket.signal.aborted) return;
		const body = Buffer.from(await response.arrayBuffer());
		if (response.headers.get("content-type") === "application/zip") {
			archives.push(`${name}:pull`);
			wire.emit("pull", response.headers.get("x-lh-delivery"));
		} else {
			assert.ok(!body.includes("lhs1_") && !body.includes("private transcript"));
			if (control?.op === "exchange" && response.ok) {
				const reply: Exchange = JSON.parse(body.toString());
				sent.set(name, control);
				replies.set(name, reply);
				wire.emit("exchange");
				for (const { chatId } of control.offers) wire.emit(`offer:${chatId}`);
				for (const { reason, offerId } of reply.closed) wire.emit(`${reason}:${offerId}`);
			} else if (control?.op === "watch" && response.status === 200) {
				const { offerIds } = JSON.parse(body.toString());
				if (control.cursor === null) assert.equal(offerIds, null);
				if (offerIds?.length === 1) wire.emit(`hint:${offerIds[0]}`);
			} else if (control?.op === "pull" && response.status === 204) {
				wire.emit(`clean:${control.offerId}`);
			} else if (push && response.ok && JSON.parse(body.toString()).received) {
				if (loseFinalAck) {
					loseFinalAck = false;
					res.destroy(); // The journal and received ID were durable before the socket went away.
					return;
				}
				wire.emit("push");
			}
		}
		// Next drops a route's framing headers and streams the body chunked.
		for (const name of ["content-length", "content-encoding", "transfer-encoding"]) response.headers.delete(name);
		res.writeHead(response.status, Object.fromEntries(response.headers));
		res.write(body);
		res.end();
	}
	let relayError: unknown;
	const server = createServer({
		cert: readFileSync(new URL("./fixtures/security-tls/cert.pem", import.meta.url)),
		key: readFileSync(new URL("./fixtures/security-tls/key.pem", import.meta.url)),
	}, (req, res) => {
		const done = relay(req, res).catch(error => { relayError = error; res.destroy(); });
		inflight.add(done);
		void done.finally(() => inflight.delete(done));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const origin = `https://research.invalid:${(server.address() as AddressInfo).port}`;
	const child = fork(new URL("./fixtures/session-sync-connector.ts", import.meta.url), [origin], {
		execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "ignore", "ipc"],
		env: { PATH: process.env.PATH, HOME: localRoot, NODE_ENV: "test", LH_DATA_DIR: localRoot, LH_AUTH_FILE: join(localRoot, "auth.json") },
	});
	// Bound a wedged real child without keeping the test alive after it exits.
	const watchdog = setTimeout(() => child.kill(), 45_000).unref();
	child.once("exit", () => clearTimeout(watchdog));
	const messages = on(child, "message", { close: ["exit"] });
	t.after(async () => {
		if (child.connected) child.disconnect();
		if (child.exitCode === null && !child.signalCode) await once(child, "exit");
		server.close();
		server.closeAllConnections();
		await once(server, "close");
		await completedWithin(Promise.all(inflight), "relay disconnects", 5000);
		if (relayError) throw relayError;
	});
	async function next() {
		const event = await messages.next();
		if (relayError) throw relayError;
		if (event.done) assert.fail("Connector exited before responding");
		return event.value[0];
	}
	assert.ok(await next() === "ready");
	function command(message: object) {
		child.send(message);
		return next();
	}
	async function local(action?: object, expected = 200): Promise<SyncStatus> {
		const { status, body } = await command({ action });
		assert.equal(status, expected);
		assert.equal(expected === 200 ? body.canHost : body.code, expected === 200 ? false : "forbidden");
		return body;
	}
	async function host(user: User, action?: object, expected = 200): Promise<SyncStatus> {
		const request = new Request(`${origin}/api/session-sync/peers`, { method: action ? "POST" : "GET",
			headers: { origin, "content-type": "application/json" }, body: JSON.stringify(action) });
		setRequestUserForTests(user);
		try {
			const response = await (action ? POST : GET)(request);
			assert.equal(response.status, expected);
			const body = await response.json();
			assert.equal(expected === 200 ? body.canHost : body.code, expected === 200 ? true : "forbidden");
			return body;
		} finally { setRequestUserForTests(undefined); }
	}
	async function pair(user: User, name: string, allow: SyncDirection) {
		const grant = await host(user, { op: "issue", name, allow });
		const token = grant.token;
		assert.ok(token);
		grants.set(`Bearer ${token}`, name);
		const status = await local({ op: "connect", name, token, origin });
		const connector = peer(status, name);
		assert.equal(connector.allow, allow);
		assert.equal(connector.automatic, allow);
		assert.deepEqual(sent.get(name)?.offers, []);
		return { name, token, peerId: connector.id, hostId: peer(grant, name).id };
	}
	async function run(link: { name: string; peerId: string }, direction: SyncDirection, transfer?: "pull" | "push") {
		const before = archives.length;
		const status = await local({ op: "run", peerId: link.peerId, direction });
		const result = status.result;
		assert.ok(result);
		assert.equal(result.failed, 0, `${link.name} ${direction}: ${peer(status, link.name).lastError ?? "failed transfer"}`);
		assert.equal(result.conflicts, 0, `${link.name} ${direction}: unexpected conflict`);
		assert.equal(result.pushed, Number(transfer === "push"));
		assert.equal(result.pulled, Number(transfer === "pull"));
		assert.deepEqual(archives.slice(before), transfer ? [`${link.name}:${transfer}`] : []);
		return peer(status, link.name);
	}
	const ids = (user: User) => runAs(user, () => chatStore.listChats().map(c => c.id).sort());
	assert.deepEqual((await local()).peers, []);
	const linkA = await pair(alpha, "Alpha", "both"), linkB = await pair(beta, "Beta", "both");
	const originId = sent.get(linkA.name)!.originId;
	assert.equal(sent.get(linkB.name)!.originId, originId);
	assert.notEqual(replies.get(linkA.name)!.originId, replies.get(linkB.name)!.originId);
	await local({ op: "automatic", peerId: linkA.peerId, automatic: "off" });
	await local({ op: "offer", peerId: linkA.peerId, chatIds: [a.id] });
	await local({ op: "offer", peerId: linkB.peerId, chatIds: [b.id] });
	assert.equal((await run(linkA, "both")).automatic, "off", "manual runs remain possible");
	await run(linkB, "both");
	assert.deepEqual(archives, []);
	assert.deepEqual(ids(alpha), []);
	assert.deepEqual(ids(beta), []);
	async function invitation(user: User, name: string, chat: ChatRecord) {
		const shares = peer(await host(user), name).shares;
		const offerId = shares[0]!.offerId;
		const { id: chatId, title } = chat;
		assert.deepEqual(shares, [{ offerId, chatId, title, source: "connector", state: "offered", present: false }]);
		assert.deepEqual(sent.get(name), { v: 1, op: "exchange", originId, accepted: [], acks: [], closed: [],
			offers: [{ offerId, chatId, title, identity: branchKey(chat) }] });
		return offerId;
	}
	const offerA = await invitation(alpha, linkA.name, a), offerB = await invitation(beta, linkB.name, b);
	for (const op of ["pull", "push"] as const) await denied(origin, linkA.token, originId, offerA, op, 404);
	await host(alpha, { op: "accept", peerId: linkA.hostId, offerId: offerA, present: false });
	await host(beta, { op: "stop", peerId: linkB.hostId, offerId: offerB });
	for (const op of ["pull", "push"] as const) await denied(origin, linkB.token, originId, offerA, op, 404);
	loseFinalAck = true;
	const interrupted = await local({ op: "run", peerId: linkA.peerId, direction: "push" });
	assert.equal(interrupted.result?.failed, 1);
	assert.equal(interrupted.result?.pushed, 0);
	assert.equal(loseFinalAck, false);
	await run(linkA, "push"); // Exchange promotes the matching pending revision without another ZIP.
	assert.equal((await run(linkB, "push")).shares[0]!.state, "stopped");
	assert.deepEqual(ids(alpha), [a.id]);
	assert.deepEqual(runAs(alpha, () => chatStore.getChat(a.id)!.messages), a.messages);
	assert.deepEqual(ids(beta), []);

	const d = runAs(beta, () => {
		const { id } = chatStore.createChat("Teaching from Beta");
		chatStore.saveMessages(id, [newUserMessage("Only Beta and Local")]);
		return chatStore.getChat(id)!;
	});
	await host(beta, { op: "offer", peerId: linkB.hostId, chatIds: [d.id] });
	const incoming = (await run(linkB, "pull")).shares.find(s => s.chatId === d.id)!;
	assert.equal(incoming.state, "offered");
	assert.deepEqual(replies.get(linkB.name)!.offers, [{ offerId: incoming.offerId, chatId: d.id, identity: branchKey(d), title: d.title }]);
	assert.deepEqual(readdirSync(join(localRoot, "chats")).sort(), ["A.json", "B.json", "C.json"]);
	await local({ op: "accept", peerId: linkB.peerId, offerId: incoming.offerId, present: false });
	await run(linkB, "pull", "pull");
	assert.deepEqual(readLocal(d.id).messages, d.messages);

	const appended = [...a.messages, newUserMessage("Alpha continuation")];
	runAs(alpha, () => chatStore.saveMessages(a.id, appended));
	assert.deepEqual(readLocal(a.id).messages, a.messages, "no host callback");
	await run(linkA, "both", "pull");
	const pulled = readLocal(a.id);
	assert.deepEqual(pulled.messages, appended);
	const title = "Renamed on Local";
	await command({ op: "rename", id: a.id, title });
	assert.equal(readLocal(a.id).updatedAt, pulled.updatedAt);
	await run(linkA, "push", "push");
	const advanced = runAs(alpha, () => chatStore.getChat(a.id)!);
	assert.equal(advanced.title, title);
	assert.deepEqual(advanced.messages, appended);
	await run(linkA, "both");
	await run(linkB, "both");
	const persisted = peer(await local(), linkA.name);
	assert.equal(persisted.automatic, "off");
	assert.deepEqual(persisted.shares.map(s => [s.chatId, s.state]), [[a.id, "accepted"]]);
	assert.deepEqual(sent.get(linkA.name)!.offers.map(o => o.chatId), [a.id], "no transit of D");
	assert.deepEqual(sent.get(linkB.name)!.offers, []);
	assert.deepEqual(ids(alpha), [a.id]);
	assert.deepEqual(ids(beta), [d.id]);
	assert.deepEqual(archives, ["Alpha:push", "Beta:pull", "Alpha:pull", "Alpha:push"]);

	// A new one-way grant needs new consent, even for the now-identical copies.
	const push = await pair(alpha, "Receive only", "push"), pull = await pair(beta, "Send only", "pull");
	const before = requests;
	for (const [link, direction] of [[push, "pull"], [pull, "push"]] as const) {
		await local({ op: "run", peerId: link.peerId, direction }, 403);
		await local({ op: "run", peerId: link.peerId, direction: "both" }, 403);
		await local({ op: "automatic", peerId: link.peerId, automatic: direction }, 403);
	}
	await local({ op: "offer", peerId: pull.peerId, chatIds: [b.id] }, 403);
	await local({ op: "autoOffer", peerId: pull.peerId, enabled: true }, 403);
	await local({ op: "autoAccept", peerId: push.peerId, autoAccept: "new" }, 403);
	await host(alpha, { op: "offer", peerId: push.hostId, chatIds: [a.id] }, 403);
	assert.equal(requests, before, "forbidden directions must not dial");
	await local({ op: "offer", peerId: push.peerId, chatIds: [a.id] });
	await run(push, "push");
	const fromLocal = peer(await host(alpha), push.name).shares[0]!;
	assert.equal(fromLocal.present, true);
	await host(alpha, { op: "accept", peerId: push.hostId, offerId: fromLocal.offerId, present: true });
	await run(push, "push", "push");
	await denied(origin, push.token, originId, fromLocal.offerId, "pull", 403);
	await host(beta, { op: "offer", peerId: pull.hostId, chatIds: [d.id] });
	const fromHost = (await run(pull, "pull")).shares[0]!;
	assert.equal(fromHost.present, true);
	await local({ op: "accept", peerId: pull.peerId, offerId: fromHost.offerId, present: true });
	await run(pull, "pull", "pull");
	await denied(origin, pull.token, originId, fromHost.offerId, "push", 403);
	assert.deepEqual(ids(alpha), [a.id]);
	assert.deepEqual(ids(beta), [d.id]);
	assert.deepEqual(readdirSync(join(localRoot, "chats")).sort(), ["A.json", "B.json", "C.json", `${d.id}.json`].sort());

	// Neither side needs to open Settings again. In particular a connector
	// must announce its acceptance before asking for the newly offered ZIP.
	await host(alpha, { op: "autoAccept", peerId: push.hostId, autoAccept: "new" });
	const sentLesson = seed("E", "Automatic upload");
	await local({ op: "offer", peerId: push.peerId, chatIds: [sentLesson.id] });
	await run(push, "push", "push");
	assert.deepEqual(runAs(alpha, () => chatStore.getChat(sentLesson.id)!.messages), sentLesson.messages);
	await local({ op: "autoAccept", peerId: pull.peerId, autoAccept: "new" });
	await host(beta, { op: "autoOffer", peerId: pull.hostId, enabled: true });
	const receivedLesson = runAs(beta, () => {
		const { id } = chatStore.createChat("Automatic download");
		chatStore.saveMessages(id, [newUserMessage("Offered and accepted in one run")]);
		return chatStore.getChat(id)!;
	});
	await run(pull, "pull", "pull");
	assert.deepEqual(readLocal(receivedLesson.id).messages, receivedLesson.messages);
	assert.equal(peer(await host(beta), pull.name).shares.find(s => s.chatId === receivedLesson.id)?.state, "accepted");
	await run(pull, "pull");

	// From here on there is no Run, browser or status poll driving the link.
	// Offer automatically only from a fresh owner, never from the connector
	// containing the unrelated manual fixture sessions.
	for (const { peerId } of [linkB, push, pull]) await local({ op: "automatic", peerId, automatic: "off" });
	const live = owner();
	const { peerId, hostId, name } = await pair(live, "Live", "both");
	await host(live, { op: "autoOffer", peerId: hostId, enabled: true });
	await local({ op: "autoAccept", peerId, autoAccept: "new" });
	const priorFiles = readdirSync(join(localRoot, "chats"));
	const firstZip = archives.length;
	automaticName = name;
	const settled = () => command({ op: "settled", peerId });
	async function armed() {
		if (!waiting) await completedWithin(once(wire, "renewal"), "pinned long poll", 5000);
		// Drain its short admission lease before a synchronous store mutation.
		await runAs(live, () => locked(async () => assert.ok(waiting)));
	}
	await completedWithin(Promise.all([once(wire, "exchange"), command({ op: "boot" })]).then(settled), "automatic catch-up", 5000);
	await armed();

	// Subscribe before the write. The TLS hop identifies the relevant run;
	// its completion in the child also fences publication, ACK and reverse push.
	const imported = ["record-changed", "workspace-imported"];
	async function observe<T>(label: string, event: string, commit: () => T, publications: string[] = []) {
		const start = performance.now();
		const result = await completedWithin((async () => {
			const [[delivery], value] = await Promise.all([once(wire, event), commit()]);
			assert.deepEqual(await settled(), publications, label);
			if (event === "pull") assert.ok(sent.get(name)?.acks.some(ack => ack.received === delivery), "unacknowledged download");
			return value;
		})(), label, 5000);
		const ms = performance.now() - start;
		assert.ok(ms < 5000, label);
		t.diagnostic(`${label}: ${Math.round(ms)} ms`);
		return result;
	}
	const newLesson = (title: string) => runAs(live, () => {
		const { id } = chatStore.createChat(title);
		chatStore.saveMessages(id, [newUserMessage("Teach pairs")]);
		return chatStore.getChat(id)!;
	});
	const lesson = await observe("auto-offer and auto-accept", "pull", () => newLesson("Live pairs"), imported);
	const { id } = lesson;
	const liveOffer = replies.get(name)!.offers.find(o => o.chatId === id)!.offerId;
	assert.deepEqual(sent.get(name)!.accepted, [liveOffer]);
	assert.deepEqual(readLocal(id).messages, lesson.messages);
	const continuation = newUserMessage("How many in two pairs?");
	const history = [...lesson.messages, continuation];
	// Two changes during reconnect legitimately return a full hint; test
	// the targeted append only after the offer's cursor is acknowledged.
	await armed();
	await observe("host append", "pull", () => {
		const hint = once(wire, `hint:${liveOffer}`);
		runAs(live, () => chatStore.saveMessages(id, history));
		return hint;
	}, imported);
	const copy = readLocal(id);
	assert.deepEqual(copy.messages, history);
	const revised = "Renamed behind NAT";
	await observe("connector rename", "push", () => command({ op: "rename", id, title: revised }));
	assert.equal(readLocal(id).updatedAt, copy.updatedAt);
	const hosted = (chatId: string) => runAs(live, () => chatStore.getChat(chatId)!);
	assert.equal(hosted(id).title, revised);
	assert.deepEqual(hosted(id).messages, history);

	const manual: string = await command({ op: "create", title: "Only by invitation" });
	const notes = [newUserMessage("Invitation only")];
	await command({ op: "save", id: manual, messages: notes });
	await observe("manual invitation", `offer:${manual}`, () => local({ op: "offer", peerId, chatIds: [manual] }));
	const offerId = sent.get(name)!.offers.find(o => o.chatId === manual)!.offerId;
	assert.ok(!replies.get(name)!.accepted.includes(offerId));
	assert.deepEqual(ids(live), [id]);
	await observe("manual acceptance", "push", () => host(live, { op: "accept", peerId: hostId, offerId, present: false }));
	assert.deepEqual(hosted(manual).messages, notes);
	await observe("host stop", `stopped:${offerId}`, () => host(live, { op: "stop", peerId: hostId, offerId }));
	await command({ op: "save", id: manual, messages: [...notes, newUserMessage("Local after stop")] });

	const node = { id: "n_pair", name: "Pair", statement: "A pair has two members", aliases: [],
		createdAt: lesson.createdAt, provenance: [{ chatId: id, messageId: continuation.id }] };
	const beforeGraph = readLocal(id);
	await observe("graph only", "pull", () => runAs(live, () => graphStore.appendNode(node)), ["workspace-imported"]);
	assert.deepEqual(await command({ op: "nodes" }), [node]);
	assert.deepEqual(readLocal(id), beforeGraph);
	// A real identical title save must exercise both directions but send no ZIP.
	await observe("clean comparison", `clean:${liveOffer}`, () => command({ op: "rename", id, title: revised }));
	assert.deepEqual(archives.slice(firstZip), ["Live:pull", "Live:pull", "Live:push", "Live:push", "Live:pull"]);

	const left = [...history, newUserMessage("Local branch")], right = [...history, newUserMessage("Hosted branch")];
	await observe("divergent edits", `conflict:${liveOffer}`, () => {
		const saving = command({ op: "save", id, messages: left });
		runAs(live, () => chatStore.saveMessages(id, right));
		return saving;
	});
	// Another discovery and transfer must not reopen the stopped or divergent pair.
	const fresh = await observe("post-conflict discovery", "pull", () => newLesson("After conflict"), imported);
	assert.deepEqual(readLocal(fresh.id).messages, fresh.messages);
	assert.deepEqual(readLocal(id).messages, left);
	assert.deepEqual(hosted(id).messages, right);
	assert.deepEqual(hosted(manual).messages, notes);
	assert.deepEqual(archives.slice(firstZip + 5), ["Live:pull", "Live:pull"]);
	assert.deepEqual(ids(live), [id, manual, fresh.id].sort());
	assert.deepEqual(ids(alpha), [a.id, sentLesson.id].sort());
	assert.deepEqual(ids(beta), [d.id, receivedLesson.id].sort());
	assert.deepEqual(readdirSync(join(localRoot, "chats")).sort(), [...priorFiles, `${id}.json`, `${manual}.json`, `${fresh.id}.json`].sort());
	await armed();
	const stopped = await local({ op: "automatic", peerId, automatic: "off" });
	await completedWithin(Promise.all(inflight), "Off disconnecting the long poll", 5000);
	assert.equal(waiting, false);
	for (const status of [stopped, await host(live)]) {
		assert.deepEqual(peer(status, name).shares.map(s => [s.chatId, s.state]), [
			[id, "conflict"], [manual, "stopped"], [fresh.id, "accepted"],
		]);
	}
});
