import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { ChatRecord } from "../src/core/contracts/chat.ts";

const root = mkdtempSync(join(tmpdir(), "lh-sync-state-"));
process.env.LH_DATA_DIR = root;
process.env.LH_AUTH_FILE = join(root, "auth.json");
writeFileSync(process.env.LH_AUTH_FILE, "{}");
process.env.LH_OIDC_ISSUER = "https://issuer.invalid/sync";
process.env.LH_OIDC_CLIENT_ID = "sync-tests";
delete process.env.LH_DESKTOP_SERVER;
delete process.env.LH_DESKTOP_API_SECRET;
delete process.env.LH_OIDC_STATE_KEY;
const fetch = globalThis.fetch;
let requests = 0;
globalThis.fetch = async () => { requests++; throw Error("Unexpected network request"); };
after(() => {
	globalThis.fetch = fetch;
	rmSync(root, { recursive: true, force: true });
	assert.equal(requests, 0);
});

// Config captures the data root at module load; static imports would use the real workspace.
const { userPaths } = await import("../config.ts");
const { subscribe } = await import("../src/core/event-bus.ts");
const { runAs, userDirectoryName } = await import("../src/core/user-context.ts");
const { claimWorkspaceUse, withWorkspaceUse } = await import("../src/core/workspace-use.ts");
const { archiveDir } = await import("../src/store/learning-archives/paths.ts");
const { ArchiveError, digest, uuid } = await import("../src/store/learning-archives/records.ts");
const { readPeers, writePeers } = await import("../src/store/session-sync.ts");
const { ensureSyncOrigin, readOrigin } = await import("../src/server/learning-archives/origin.ts");
const { branchKey } = await import("../src/server/learning-archives/receipts.ts");
const { accept, authorize, grantFor, issue, loadOwner, offer, peers, remove, setAutoOffer, stop, update } = await import("../src/server/session-sync/state.ts");
const { installAutomaticSink, routeMutation, mergeHints } = await import("../src/server/session-sync/signals.ts");
const { sessionChanged } = await import("../src/store/session-changes.ts");
const { deleteIdleChatRecord } = await import("../src/server/chats.ts");
const { stores } = await import("../src/server/stores.ts");
const { folderDeletionScope } = await import("../src/core/index.ts");
const { sourceDirectory } = await import("../src/server/source-organization.ts");
const { deleteFolderWithSessions } = await import("../src/server/source-deletion.ts");

const registry = () => join(archiveDir(), "session-sync.json");
const originFile = () => join(archiveDir(), "origin.json");
const user = () => ({ sub: randomUUID() });
const at = "2026-01-01T00:00:00.000Z";
function chat(id: string, title = id): ChatRecord {
	return { id, title, createdAt: at, updatedAt: at, messages: [] };
}
function save(record: ChatRecord) {
	const dir = userPaths().chats;
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `${record.id}.json`);
	writeFileSync(file, JSON.stringify(record));
	return file;
}
async function host() {
	const token = await issue("Laptop", "both");
	const grant = grantFor(token);
	assert.ok(grant);
	return { token, ...grant };
}

test("unsafe subjects use their directory tag; the same chat ID and revocation stay owner-local", async () => {
	const a = { sub: `issuer/../${randomUUID()}` }, b = user();
	const [first, second] = await Promise.all([a, b].map(owner => runAs(owner, async () => {
		const grant = await host();
		assert.equal(grant.tag, userDirectoryName(owner.sub));
		save(chat("shared", owner === a ? "Alpha" : "Beta"));
		await offer(grant.peerId, ["shared"]);
		return grant;
	})));
	assert.ok(first && second);
	assert.notEqual(first.tag, a.sub);
	await runAs({ sub: first.tag }, async () => {
		const peer = await authorize(first.token, first.peerId);
		assert.deepEqual(peer.shares.map(s => s.title), ["Alpha"]);
		await assert.rejects(authorize(second.token, first.peerId), { code: "unauthorized" });
		await remove(first.peerId);
		assert.equal(grantFor(first.token), undefined);
		await assert.rejects(authorize(first.token, first.peerId), { code: "unauthorized" });
		await assert.rejects(offer(first.peerId, ["shared"]), { code: "not_found" });
		assert.deepEqual(await readPeers(), []);
	});
	await runAs(b, async () => {
		const peer = await authorize(second.token, second.peerId);
		assert.deepEqual(peer.shares.map(s => s.title), ["Beta"]);
	});
});

test("concurrent grants survive first install; only token digests persist in an owner-only file", () => runAs(user(), async () => {
	assert.deepEqual(await peers(), []);
	const tokens = await Promise.all([issue("  Phone  ", "pull"), issue("Desktop", "push")]);
	assert.equal(new Set(tokens).size, 2);
	assert.equal(lstatSync(registry()).mode & 0o777, 0o600);
	const raw = readFileSync(registry(), "utf8");
	const saved = await readPeers();
	assert.deepEqual(saved.map(p => p.name).sort(), ["Desktop", "Phone"]);
	for (const [i, token] of tokens.entries()) {
		assert.ok(/^lhs1_[A-Za-z0-9_-]{43}$/.test(token));
		assert.ok(!raw.includes(token));
		const peer = saved.find(p => p.role === "host" && p.tokenHash === digest(token));
		assert.ok(peer);
		assert.equal(peer.allow, i === 0 ? "pull" : "push");
		assert.equal(grantFor(token)?.peerId, peer.id);
	}
	save(chat("one"));
	await assert.rejects(offer(grantFor(tokens[1]!)!.peerId, ["one"]), { code: "forbidden" });
	await offer(grantFor(tokens[0]!)!.peerId, ["one"]);
	assert.equal(lstatSync(registry()).mode & 0o777, 0o600);
}));

test("authorization rechecks disk, and loading two owners with the same digest fails closed", async () => {
	const a = user(), b = user();
	const { token, peerId } = await runAs(a, host);
	const [original] = await runAs(a, readPeers);
	assert.ok(original);
	await runAs(b, async () => {
		await ensureSyncOrigin();
		await writePeers([{ ...original, id: randomUUID() }]);
		await loadOwner();
	});
	assert.equal(grantFor(token), undefined);
	await runAs(b, async () => {
		await writePeers([]);
		await loadOwner();
	});
	await runAs(a, async () => {
		await loadOwner();
		assert.equal(grantFor(token)?.peerId, peerId);
		await writePeers([]); // Disk revocation before the next index refresh.
		await assert.rejects(authorize(token, peerId), { code: "unauthorized" });
		await loadOwner();
		assert.equal(grantFor(token), undefined);
	});
});

test("origin installation needs a cut; existing links forbid repair by silent replacement", () => runAs(user(), async () => {
	const release = claimWorkspaceUse();
	try { await assert.rejects(ensureSyncOrigin(), { code: "workspace_busy" }); }
	finally { release(); }
	assert.equal(await readOrigin(), undefined);
	const id = await ensureSyncOrigin();
	assert.match(id, uuid);
	assert.equal(lstatSync(originFile()).mode & 0o777, 0o600);
	await host();
	assert.equal(await ensureSyncOrigin(), id);
	assert.equal(await readOrigin(), id);
	const before = readFileSync(registry(), "utf8");
	rmSync(originFile());
	await assert.rejects(ensureSyncOrigin(), ArchiveError);
	await assert.rejects(issue("Replacement", "pull"), ArchiveError);
	assert.equal(existsSync(originFile()), false);
	writeFileSync(originFile(), "{}");
	await assert.rejects(ensureSyncOrigin(), ArchiveError);
	assert.equal(readFileSync(originFile(), "utf8"), "{}");
	assert.equal(readFileSync(registry(), "utf8"), before);
}));

test("a corrupt or symlinked registry cannot be read or replaced and does not disable other owners", async () => {
	const healthy = user();
	const { token, peerId } = await runAs(healthy, host);
	const target = runAs(healthy, registry);
	const before = readFileSync(target, "utf8");
	await runAs(user(), async () => {
		await ensureSyncOrigin();
		const file = registry();
		for (const bad of ['{"version":1,"peers":[{}]}', '{"version":1,"peers":[],"peers":[]}']) {
			writeFileSync(file, bad, { mode: 0o600 });
			await assert.rejects(peers(), ArchiveError);
			await assert.rejects(issue("New", "both"), ArchiveError);
			assert.equal(readFileSync(file, "utf8"), bad);
		}
		rmSync(file);
		symlinkSync(target, file);
		await assert.rejects(peers(), ArchiveError);
		await assert.rejects(issue("New", "both"), ArchiveError);
		assert.ok(lstatSync(file).isSymbolicLink());
	});
	assert.equal(readFileSync(target, "utf8"), before);
	await runAs(healthy, async () => assert.equal((await authorize(token, peerId)).id, peerId));
});

test("auto-offer fails atomically on unsafe records, then persists once across concurrent requests", () => runAs(user(), async () => {
	const { peerId } = await host();
	const file = save(chat("first"));
	const unsafe = join(userPaths().chats, "second.json");
	symlinkSync(file, unsafe);
	await assert.rejects(setAutoOffer(peerId, true), ArchiveError);
	const prior = (await readPeers())[0]!;
	assert.ok(!prior.autoOffer);
	assert.deepEqual(prior.shares, []);
	rmSync(unsafe);
	await Promise.all([setAutoOffer(peerId, true), setAutoOffer(peerId, true)]);
	const peer = (await readPeers())[0]!;
	assert.equal(peer.autoOffer, true);
	assert.deepEqual(peer.shares.map(s => s.chatId), ["first"]);
	await stop(peerId, peer.shares[0]!.offerId);
	await loadOwner(peerId);
	assert.deepEqual((await readPeers())[0]!.shares.map(s => s.state), ["stopped"]);
}));
test("overlapping batches serialize without partial offers; stale decisions cannot affect reselection", () => runAs(user(), async () => {
	const { peerId } = await host();
	for (const id of ["a", "b", "c"]) save(chat(id));
	await assert.rejects(offer(peerId, ["a", "missing"]), { code: "not_found" });
	assert.deepEqual((await peers())[0]!.shares, []);
	const batches = [["a", "b"], ["c", "b"]];
	const results = await Promise.allSettled(batches.map(ids => offer(peerId, ids)));
	const winner = results.findIndex(r => r.status === "fulfilled");
	assert.notEqual(winner, -1);
	const loser = results[1 - winner]!;
	assert.ok(loser.status === "rejected" && loser.reason instanceof ArchiveError);
	assert.equal(loser.reason.code, "selection_stale");
	const { shares } = (await peers())[0]!;
	assert.deepEqual(shares.map(s => s.chatId).sort(), [...batches[winner]!].sort());
	const prior = shares.find(s => s.chatId === "b")!;
	await assert.rejects(accept(peerId, prior.offerId, true), ArchiveError);
	await stop(peerId, prior.offerId);
	await offer(peerId, ["b"]);
	await assert.rejects(stop(peerId, prior.offerId), ArchiveError);
	const active = (await peers())[0]!.shares.filter(s => s.chatId === "b" && s.state === "offered");
	assert.equal(active.length, 1);
	assert.notEqual(active[0]!.offerId, prior.offerId);
}));

test("acceptance rechecks the displayed local copy, including when it appears or disappears", () => runAs(user(), async () => {
	const { peerId } = await host();
	const [peer] = await readPeers();
	assert.ok(peer);
	const records = [chat("existing"), chat("empty")] as const;
	peer.remoteOriginId = randomUUID();
	for (const record of records) peer.shares.push({
		offerId: randomUUID(), chatId: record.id, identity: branchKey(record), title: record.title,
		source: "connector", state: "offered", present: false,
	});
	await writePeers([peer]);
	const [existing, empty] = peer.shares;
	assert.ok(existing && empty);
	save(records[0]);
	const disappearing = save(records[1]);
	await assert.rejects(accept(peerId, existing.offerId, false), { code: "selection_stale" });
	rmSync(disappearing);
	await assert.rejects(accept(peerId, empty.offerId, true), { code: "selection_stale" });
	assert.deepEqual((await peers())[0]!.shares.map(s => s.state), ["offered", "offered"]);
	await accept(peerId, existing.offerId, true);
	await accept(peerId, empty.offerId, false);
	assert.deepEqual((await readPeers())[0]!.shares.map(s => [s.state, s.present]), [["accepted", true], ["accepted", false]]);
	await stop(peerId, empty.offerId);
	await assert.rejects(accept(peerId, empty.offerId, false), ArchiveError);
	assert.equal((await peers())[0]!.shares.find(s => s.offerId === empty.offerId)?.state, "stopped");
}));

test("synchronous purge queues a durable stop across links even if the same record immediately returns", () => runAs(user(), async () => {
	const first = await host();
	const second = await issue("Phone", "pull");
	const record = chat("deleted");
	save(record);
	save(chat("untouched"));
	await offer(first.peerId, [record.id, "untouched"]);
	await offer(grantFor(second)!.peerId, [record.id]);
	await withWorkspaceUse(() => {
		assert.equal(deleteIdleChatRecord(record.id).ok, true);
		save(record);
	});
	const all = (await peers()).flatMap(p => p.shares);
	assert.deepEqual(all.filter(s => s.chatId === record.id).map(s => s.state), ["stopped", "stopped"]);
	assert.equal(all.find(s => s.chatId === "untouched")?.state, "offered");
	assert.deepEqual((await readPeers()).flatMap(p => p.shares), all);
}));

test("folder removal stops only the selected descendant offers, before another sync can use them", () => runAs(user(), async () => {
	const { peerId } = await host();
	const inside = stores.chatStore.createChat("Inside"), outside = stores.chatStore.createChat("Outside");
	stores.sourceOrganizationStore.write({ version: 1, folders: [{ id: "outer", name: "Outer", parentId: null, createdAt: at }],
		placements: { [inside.id]: { folderId: "outer" } } });
	await offer(peerId, [inside.id, outside.id]);
	const scope = folderDeletionScope(sourceDirectory.read(), "outer");
	await withWorkspaceUse(() => deleteFolderWithSessions("outer", "preserve-graph", scope));
	assert.deepEqual((await peers())[0]!.shares.map(s => s.state), ["stopped", "offered"]);
	assert.ok(stores.chatStore.getChat(outside.id));
}));
test("a corrupt local record is not interpreted as a session deletion", () => runAs(user(), async () => {
	const { peerId } = await host();
	const file = save(chat("damaged"));
	await offer(peerId, ["damaged"]);
	writeFileSync(file, "{");
	await assert.rejects(loadOwner(), ArchiveError);
	assert.equal((await readPeers())[0]!.shares[0]!.state, "offered");
}));

test("restart stops missing and reincarnated sessions but keeps renamed sessions and their original offer title", () => runAs(user(), async () => {
	const { peerId } = await host();
	const missing = save(chat("missing"));
	save(chat("reused"));
	save(chat("renamed", "Initial title"));
	await offer(peerId, ["missing", "reused", "renamed"]);
	rmSync(missing);
	save({ ...chat("reused"), createdAt: "2025-01-01T00:00:00.000Z" });
	save(chat("renamed", "New title"));
	await loadOwner();
	const { shares } = (await readPeers())[0]!;
	assert.equal(shares.find(s => s.chatId === "missing")?.state, "stopped");
	assert.equal(shares.find(s => s.chatId === "reused")?.state, "conflict");
	const unchanged = shares.find(s => s.chatId === "renamed");
	assert.equal(unchanged?.state, "offered");
	assert.equal(unchanged?.title, "Initial title");
}));

test("only settled changes for this owner and direction wake an indexed link", async () => {
	const a = { sub: "unsafe/" + randomUUID() }, b = user();
	const id = randomUUID(), offerId = randomUUID();
	const wakes: unknown[] = [], modes: unknown[] = [];
	installAutomaticSink({
		configure: (...args) => modes.push(args),
		wake: (owner, peer, hint) => wakes.push([owner, peer, hint && [...hint]]),
	});
	for (const account of [a, b]) await runAs(account, async () => {
		await ensureSyncOrigin();
		const record = chat("shared");
		save(record);
		await update(list => list.push({
			id, name: "phone", role: "connector", allow: "both", automatic: "both", autoOffer: true,
			origin: "https://research.invalid", token: "lhs1_" + "A".repeat(43), remoteOriginId: randomUUID(),
			shares: [{ offerId, chatId: record.id, title: record.title, source: "connector", state: "accepted",
				present: true, identity: branchKey(record) }],
		}));
		await loadOwner();
		await update(([p]) => { p!.lastRunAt = at; p!.shares[0]!.lastError = "workspace_busy"; });
		await assert.rejects(update(([p]) => { p!.autoOffer = false; throw Error("rollback"); }));
	});
	assert.equal(modes.length, 2);
	const saved = () => sessionChanged({ kind: "saved", chatId: "shared" });
	saved();
	routeMutation({ kind: "graph" });
	assert.deepEqual(wakes, []);
	await runAs(a, async () => {
		saved();
		sessionChanged({ kind: "saved", chatId: "private" });
		sessionChanged({ kind: "created", chatId: "private" });
		sessionChanged({ kind: "graph" });
		const key = "user:" + userDirectoryName(a.sub);
		assert.deepEqual(wakes.splice(0), [[key, id, [offerId]], [key, id, []], [key, id, null]]);
		await update(([p]) => { if (p?.role === "connector") p.automatic = "pull"; });
		saved();
		sessionChanged({ kind: "graph" });
		await stop(id, offerId);
		sessionChanged({ kind: "created", chatId: "shared" });
		assert.deepEqual(wakes.splice(0), [[key, id, []]]);
		await update(([p]) => { if (p?.role === "connector") p.automatic = "off"; });
		await setAutoOffer(id, false);
		await remove(id);
		saved();
	});
	runAs(b, saved);
	assert.deepEqual(wakes, [["user:" + b.sub, id, [offerId]]]);
});

test("only visible durable transitions invalidate the owner's browser status", async t => {
	const owner = { sub: "issuer/" + randomUUID() }, events: unknown[] = [], other: unknown[] = [];
	t.after(runAs(owner, () => subscribe(event => events.push(event))));
	t.after(runAs(user(), () => subscribe(event => other.push(event))));
	await runAs(owner, async () => {
		const id = randomUUID();
		await ensureSyncOrigin();
		await writePeers([{ role: "host", id, allow: "both", tokenHash: digest(randomUUID()), name: "Laptop", shares: [] }]);
		await loadOwner();
		await update(([p]) => { p!.remoteOriginId = randomUUID(); });
		await assert.rejects(offer(id, ["missing"]), { code: "not_found" });
		assert.deepEqual(events, []);
		const expectChange = () => assert.deepEqual(events.splice(0), [{ type: "session-sync-changed" }]);
		const incoming = chat("pending");
		const offerId = randomUUID();
		await update(([p]) => p!.shares.push({ offerId, chatId: incoming.id, state: "offered", present: false,
			title: incoming.title, source: "connector", identity: branchKey(incoming) }));
		expectChange();
		save(incoming);
		await loadOwner();
		expectChange();
		await accept(id, offerId, true);
		expectChange();
		await update(([p]) => { p!.shares[0]!.lastError = "archive_capacity"; });
		expectChange();
		await update(([p]) => { p!.lastRunAt = at; p!.lastResult = { pushed: 0, pulled: 0, unchanged: 0, conflicts: 0, failed: 1 }; });
		expectChange();
		await loadOwner();
		await update(([p]) => { p!.lastRunAt = at; p!.shares[0]!.lastError = "archive_capacity"; });
		assert.deepEqual(events, []);
		await stop(id, offerId);
		expectChange();
		await remove(id);
		expectChange();
		await loadOwner();
		assert.deepEqual(events, []);
	});
	assert.deepEqual(other, []);
});
test("hint batches deduplicate, then saturate at 257 offers", () => {
	const ids = new Set(Array.from({ length: 256 }, () => randomUUID()));
	const batch = mergeHints(new Set(), ids);
	assert.deepEqual(mergeHints(batch, ids), ids);
	assert.equal(mergeHints(batch, new Set([randomUUID()])), null);
	assert.equal(mergeHints(null, ids), null);
	assert.equal(mergeHints(new Set(), null), null);
});
