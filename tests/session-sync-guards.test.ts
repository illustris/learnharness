import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { ChatRecord, GraphNode, JobRecord } from "../src/core/contracts.ts";
import type { ImportOptions } from "../src/core/learning-archives.ts";
import type { Upload } from "../src/server/learning-archives/operations.ts";
import type { Transfer } from "../src/server/session-sync/archive.ts";

// Config and the native stores capture their paths at module initialization.
const root = await mkdtemp(join(tmpdir(), "lh-sync-guards-"));
process.env.LH_DATA_DIR = root;
process.env.LH_AUTH_FILE = join(root, "auth.json");
await writeFile(process.env.LH_AUTH_FILE, "{}");
process.env.LH_OIDC_ISSUER = "https://issuer.invalid/guards";
process.env.LH_OIDC_CLIENT_ID = "sync-guards";
delete process.env.LH_OIDC_STATE_KEY;
delete process.env.LH_DESKTOP_SERVER;
delete process.env.LH_DESKTOP_API_SECRET;
const fetch = globalThis.fetch;
let requests = 0;
globalThis.fetch = async () => { requests++; throw Error("Unexpected network request"); };
after(async () => {
	globalThis.fetch = fetch;
	await rm(root, { recursive: true, force: true });
	assert.equal(requests, 0);
});

const { userPaths } = await import("../config.ts");
const { subscribe } = await import("../src/core/event-bus.ts");
const { archiveCanonical } = await import("../src/core/learning-archives.ts");
const { DEFAULT_RENDER_SETTINGS } = await import("../src/core/render-settings.ts");
const { runAs } = await import("../src/core/user-context.ts");
const { claimWorkspaceUse, withArchiveCut } = await import("../src/core/workspace-use.ts");
const { readArchive, writeArchive } = await import("../src/server/learning-archives/codec.ts");
const { historyPolicy } = await import("../src/server/learning-archives/history.ts");
const { snapshot } = await import("../src/server/learning-archives/manifest.ts");
const { discard } = await import("../src/server/learning-archives/operations.ts");
const { planImport } = await import("../src/server/learning-archives/planner.ts");
const { branchKey } = await import("../src/server/learning-archives/receipts.ts");
const { ensureRecovered } = await import("../src/server/learning-archives/recovery.ts");
const { captureWorkspace, commitPlan } = await import("../src/server/learning-archives/workspace.ts");
const { freeze, receive, stageUpload } = await import("../src/server/session-sync/archive.ts");
const { accept, issue, loadOwner, peers, remove, stop, update } = await import("../src/server/session-sync/state.ts");
const { captureInventory, readLive } = await import("../src/store/learning-archives/inventory.ts");
const { recoverTransactions } = await import("../src/store/learning-archives/journal.ts");
const { archiveDir } = await import("../src/store/learning-archives/paths.ts");
const { digest, stage } = await import("../src/store/learning-archives/records.ts");
const { writePeers } = await import("../src/store/session-sync.ts");

const at = "2026-01-01T00:00:00.000Z";
const lesson: ChatRecord = {
	version: 2, kind: "teach", id: "chat_guard", title: "Addition", createdAt: at, updatedAt: at,
	messages: [{ role: "user", id: "first", content: "Add two pairs", timestamp: 1 }],
};
const longer: ChatRecord = { ...lesson, messages: [...lesson.messages, { role: "user", id: "second", content: "And one more?", timestamp: 2 }] };
const evidence: GraphNode = { id: "n_sum", name: "Sum", statement: "Two pairs make four", createdAt: at,
	aliases: [], provenance: [{ chatId: lesson.id, messageId: "first" }] };
const orphan: JobRecord = { id: "job_unrelated", chatId: "chat_elsewhere", kind: "research", toolCallId: "lookup",
	status: "done", activity: "finished", createdAt: at, updatedAt: at, result: { brief: "Stored result", sources: [] } };
const signal = new AbortController().signal;
const chatPath = () => join(userPaths().chats, `${lesson.id}.json`);
async function saveChat(chat: ChatRecord) {
	await mkdir(userPaths().chats, { recursive: true });
	await writeFile(chatPath(), JSON.stringify(chat));
}
function hosted(name: string, check: (ref: Transfer) => Promise<void>, local?: ChatRecord) {
	test(name, () => runAs({ sub: randomUUID() }, async () => {
		await writeFile(userPaths().authFile, "{}");
		await ensureRecovered();
		if (local) await saveChat(local);
		const token = await issue("Connector", "both"), offerId = randomUUID(), originId = randomUUID();
		const peerId = await update(([peer]) => {
			assert.ok(peer);
			peer.remoteOriginId = originId;
			peer.shares.push({ offerId, chatId: lesson.id, identity: branchKey(lesson), title: lesson.title,
				source: "connector", state: "offered", present: !!local });
			return peer.id;
		});
		await accept(peerId, offerId, !!local);
		await check({ peerId, offerId, originId, token });
	}));
}
async function share() { return (await peers())[0]!.shares[0]!; }

// Use a valid native ZIP and matching manifest digest even for disallowed payloads.
interface Payload {
	scope?: "workspace" | "sessions";
	originId?: string;
	chats?: ChatRecord[];
	nodes?: GraphNode[];
	extra?: { kind: "render" | "sources" | "job"; id?: string; value: unknown };
}
interface Packet { file: string; size: number; deliveryId: string; revision: string }
async function pack(ref: Transfer, payload: Payload = {}): Promise<Packet> {
	const dir = await mkdtemp(join(root, "sender-")), file = join(dir, "send.zip");
	const { scope = "sessions", originId = ref.originId, chats = [lesson], nodes = [evidence], extra } = payload;
	const records = [];
	for (const chat of chats) records.push(await stage(dir, "chat", chat.id, JSON.stringify(chat)));
	if (nodes.length) records.push(await stage(dir, "nodes", "", nodes.map(row => JSON.stringify(row)).join("\n") + "\n"));
	if (extra) records.push(await stage(dir, extra.kind, extra.id ?? "", JSON.stringify(extra.value)));
	const archive = snapshot(scope, originId, records);
	await writeArchive(archive, file, signal);
	return { file, size: (await stat(file)).size, deliveryId: randomUUID(), revision: digest(archiveCanonical(archive.manifest.entries)) };
}
async function staged<T>(packet: Packet, apply: (op: Upload) => Promise<T>) {
	await ensureRecovered();
	const op = await stageUpload(packet.size);
	try {
		await copyFile(packet.file, op.file);
		op.offset = op.size;
		return await apply(op);
	} finally { await discard(op); }
}
function deliver(ref: Transfer, packet: Packet) {
	return staged(packet, op => receive(ref, op, packet.deliveryId, packet.revision, signal));
}

// Inventory covers every native record and the receipt book, but not the sync
// checkpoint. Check success markers too: a redundant commit could write equal bytes.
async function noPublication(action: () => Promise<void>, statusChanged = false) {
	const dir = await mkdtemp(join(root, "comparison-")), success = join(archiveDir(), "success");
	async function capture() {
		return { hash: (await captureInventory(dir)).hash, commits: existsSync(success) ? (await readdir(success)).sort() : [] };
	}
	const before = await capture(), events: string[] = [];
	const unsubscribe = subscribe(event => events.push(event.type));
	try { await action(); } finally { unsubscribe(); }
	assert.deepEqual(await capture(), before);
	assert.deepEqual(events, statusChanged ? ["session-sync-changed"] : []);
}
async function reject(ref: Transfer, packet: Packet, code: string, state: string) {
	await noPublication(() => assert.rejects(deliver(ref, packet), { code }), state !== "accepted");
	const current = await share();
	assert.equal(current.state, state);
	assert.equal(current.received, undefined);
}

const refused: Record<string, Payload> = {
	"workspace scope even with only the selected chat": { scope: "workspace" },
	"another chat alongside the accepted one": { chats: [lesson, { ...lesson, id: "chat_other" }] },
	"a substituted chat": { chats: [{ ...lesson, id: "chat_other" }], nodes: [] },
	"an unpinned archive origin": { originId: randomUUID() },
	"the same ID with another creation instant": { chats: [{ ...lesson, createdAt: "2025-12-31T00:00:00.000Z" }] },
	"the same ID with a different session kind": { chats: [{ ...lesson, kind: "practice" }] },
	"a native model override": { chats: [{ ...lesson, settings: { model: { provider: "remote", id: "model" } } }] },
	"a thinking override alone": { chats: [{ ...lesson, settings: { thinkingLevel: "high" } }] },
	"workspace render preferences": { extra: { kind: "render", value: DEFAULT_RENDER_SETTINGS } },
	"a notes source registry": { extra: { kind: "sources", value: {} } },
	"unselected provenance mixed into selected evidence": { nodes: [{ ...evidence,
		provenance: [...evidence.provenance, { chatId: "chat_other", messageId: "private" }] }] },
	"an unreferenced graph definition": { nodes: [evidence, { ...evidence, id: "n_other", provenance: [] }] },
	"a terminal orphan job": { extra: { kind: "job", id: orphan.id, value: orphan } },
};
for (const [name, payload] of Object.entries(refused)) {
	hosted(`receive rejects ${name} without publishing or acknowledging`, async ref => {
		await reject(ref, await pack(ref, payload), "invalid_archive", "accepted");
	});
}

hosted("a chat-only revision cannot authorize a ZIP containing graph evidence", async ref => {
	const packet = await pack(ref), chatOnly = await pack(ref, { nodes: [] });
	await reject(ref, { ...packet, revision: chatOnly.revision }, "invalid_archive", "accepted");
});

hosted("an intervening identical local creation is neither an export source nor an approved target", async ref => {
	const packet = await pack(ref, { chats: [longer] });
	await saveChat(lesson);
	const frozen = await freeze(ref, signal);
	if (frozen) {
		await frozen.dispose();
		assert.fail("An unapproved local copy was exported");
	}
	await reject(ref, packet, "session_conflict", "conflict");
});

hosted("reusing the ID of an accepted local chat blocks its old transfer", async ref => {
	const packet = await pack(ref, { chats: [longer] });
	await saveChat({ ...lesson, createdAt: "2026-02-01T00:00:00.000Z" });
	await reject(ref, packet, "session_conflict", "conflict");
}, lesson);

hosted("a missing previously present copy is stopped, not recreated", async ref => {
	await rm(chatPath());
	await reject(ref, await pack(ref), "not_found", "stopped");
}, lesson);

hosted("busy workspace defers an accepted upload; the same delivery succeeds when idle", async ref => {
	const packet = await pack(ref), release = claimWorkspaceUse();
	try { await reject(ref, packet, "workspace_busy", "accepted"); } finally { release(); }
	await deliver(ref, packet);
	assert.equal((await share()).received, packet.deliveryId);
	assert.ok(await readLive({ kind: "chat", id: lesson.id }));
});

hosted("a title edited after planning survives the final cut; no partial graph or ACK", async ref => {
	const packet = await pack(ref, { chats: [longer] });
	const edited = JSON.stringify({ ...lesson, title: "Edited here" });
	await staged(packet, async op => {
		// Interleave a synchronous native write at grant reauthorization, after
		// capture. Keep the same branch identity so only the inventory fence helps.
		let admitted = false, changed = false;
		const run = op.space.run;
		op.space.run = work => { admitted = true; return run(work); };
		const transfer = { ...ref, get token() {
			if (admitted && !changed) {
				writeFileSync(chatPath(), edited);
				changed = true;
			}
			return ref.token;
		} };
		await assert.rejects(receive(transfer, op, packet.deliveryId, packet.revision, signal), { code: "preview_stale" });
	});
	assert.equal(await readFile(chatPath(), "utf8"), edited);
	assert.equal(await readLive({ kind: "nodes", id: "" }), undefined);
	assert.equal(await readLive({ kind: "receipts", id: "" }), undefined);
	const current = await share();
	assert.equal(current.state, "accepted");
	assert.equal(current.received, undefined);
}, lesson);

for (const action of ["stop", "revoke"] as const) {
	hosted(`${action} after initial authorization blocks publication of the staged upload`, async ref => {
		const packet = await pack(ref);
		await staged(packet, async op => {
			// Pause at entry to the real charged work, after receive admitted the grant.
			const run = op.space.run;
			op.space.run = async work => {
				if (action === "stop") await stop(ref.peerId, ref.offerId);
				else await remove(ref.peerId);
				return run(work);
			};
			await noPublication(() => assert.rejects(receive(ref, op, packet.deliveryId, packet.revision, signal),
				{ code: action === "stop" ? "not_found" : "unauthorized" }), true);
		});
		if (action === "stop") assert.equal((await share()).state, "stopped");
		else assert.deepEqual(await peers(), []);
	});
}

// Seed branch receipts through the same native planner and journal used for a
// learner's manual import, not by inventing a receipt or a destination mapping.
function manualImport(packet: Packet, fork = false) {
	return staged(packet, async op => {
		const options: ImportOptions = { mode: "merge", graph: "preserve" };
		if (fork) options.sessionActions = { [lesson.id]: { action: "fork" } };
		const optionsHash = digest(archiveCanonical(options)), archiveHash = digest(await readFile(op.file));
		const source = await readArchive(op.file, op.dir, signal);
		const plan = await planImport(source, await captureWorkspace(op.dir), options, op.dir, historyPolicy);
		assert.equal(plan.review.sessions[0]!.action, fork ? "fork" : "create");
		const result = await commitPlan({ ...plan, owner: op.owner, uploadId: op.id, archiveHash, optionsHash }, op.dir, archiveHash, optionsHash);
		return result.sessionIds[0]!;
	});
}

hosted("even an empty accepted target cannot recreate a deleted native archive branch", async ref => {
	assert.equal(await manualImport(await pack(ref, { nodes: [] })), lesson.id);
	await rm(chatPath());
	await reject(ref, await pack(ref, { chats: [longer] }), "not_found", "stopped");
});

hosted("sync cannot follow a manually chosen fork or publish its new evidence", async ref => {
	const forkId = await manualImport(await pack(ref, { nodes: [] }), true);
	assert.notEqual(forkId, lesson.id);
	assert.ok(await readLive({ kind: "chat", id: forkId }));
	await reject(ref, await pack(ref, { chats: [longer] }), "session_conflict", "conflict");
}, { ...lesson, messages: [{ role: "user", id: "first", content: "Different history", timestamp: 1 }] });

async function crashBeforeCheckpoint(ref: Transfer) {
	const before = await peers(), packet = await pack(ref);
	await deliver(ref, packet);
	assert.equal((await share()).received, packet.deliveryId);
	assert.ok(await readLive({ kind: "receipts", id: "" }));
	assert.ok(await readLive({ kind: "nodes", id: "" }));
	// Reconstruct the durable boundary: publication survived, the separate
	// peer-state write did not. Reload consent from disk as on startup.
	await writePeers(before);
	await withArchiveCut(recoverTransactions);
	await loadOwner();
	const pending = await share();
	assert.equal(pending.present, false);
	assert.equal(pending.received, undefined);
	return packet;
}

hosted("a committed first delivery can be re-acknowledged after restart without another publication", async ref => {
	const packet = await crashBeforeCheckpoint(ref);
	await noPublication(async () => {
		await deliver(ref, packet);
		const restored = await share();
		assert.equal(restored.present, true);
		assert.equal(restored.received, packet.deliveryId);
		assert.ok(restored.base);
		await deliver(ref, packet);
	}, true);
});

hosted("a compatible prefix receipt does not approve a different first delivery after restart", async ref => {
	await crashBeforeCheckpoint(ref);
	const changed = await pack(ref, { chats: [longer], nodes: [evidence, { ...evidence, id: "n_second", statement: "One more is five" }] });
	await reject(ref, changed, "session_conflict", "conflict");
});
