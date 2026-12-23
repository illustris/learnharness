import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import type { SideChatThread } from "../src/core/contracts.ts";
import type { SessionMutation } from "../src/store/session-changes.ts";

const root = mkdtempSync(join(tmpdir(), "lh-session-changes-"));
process.env.LH_DATA_DIR = root;
process.env.LH_AUTH_FILE = join(root, "auth.json");
writeFileSync(process.env.LH_AUTH_FILE, "{}");
delete process.env.LH_DESKTOP_SERVER;
delete process.env.LH_DESKTOP_API_SECRET;
delete process.env.LH_OIDC_STATE_KEY;
delete process.env.LH_OIDC_ISSUER;
after(() => rmSync(root, { recursive: true, force: true }));

// Load config and adapters only after isolating the data and auth paths.
const { userPaths } = await import("../config.ts");
const { newUserMessage } = await import("../src/core/native-messages.ts");
const { runAs, userDirectoryName } = await import("../src/core/user-context.ts");
const { assertWorkspaceWrite, withArchiveCut, withWorkspaceUse, workspaceOwner } = await import("../src/core/workspace-use.ts");
const changes = await import("../src/store/session-changes.ts");
const { onSessionChange, sessionChanged } = changes;
const { chatStore, clearArchiveHold } = await import("../src/store/chats.ts");
const { jobStore } = await import("../src/store/jobs.ts");
const { graphStore } = await import("../src/store/graph.ts");
const { sourceOrganizationStore } = await import("../src/store/source-organization.ts");

const at = "2026-12-01T00:00:00.000Z";
const stage = { model: "test:model", steps: [] };
const extraction = { startedAt: 1, at, durationMs: 1, stages: { extractor: stage, auditor: stage } };
const saved = (chatId: string): SessionMutation => ({ kind: "saved", chatId });
const graph: SessionMutation = { kind: "graph" };

function observe(t: TestContext, listen = onSessionChange) {
	const changes: SessionMutation[] = [];
	t.after(listen(change => { changes.push(change); }));
	return (...expected: SessionMutation[]) => assert.deepEqual(changes.splice(0), expected);
}

test("the listener sees the committed creation, same-timestamp rename and actual unlink even if another listener fails", t => {
	const logs = t.mock.method(console, "error", () => {});
	t.after(onSessionChange(() => { throw new Error("private lesson"); }));
	const seen: unknown[] = [];
	t.after(onSessionChange(change => {
		if (change.kind !== "graph") seen.push([change, chatStore.getChat(change.chatId)?.title]);
	}));
	const chat = chatStore.createChat("First title");
	const chatId = chat.id;
	assert.equal(chatStore.renameChat(chatId, "Revised").updatedAt, chat.updatedAt);
	assert.equal(chatStore.deleteChat(chatId), true);
	assert.equal(chatStore.deleteChat(chatId), false);
	assert.deepEqual(seen, [
		[{ kind: "created", chatId }, "First title"], [saved(chatId), "Revised"], [{ kind: "deleted", chatId }, undefined],
	]);
	assert.equal(logs.mock.callCount(), 0);
});

test("portable chat records signal saves, not private settings, resume barriers or hold release", t => {
	const { id } = chatStore.createChat("Portable records");
	const expect = observe(t);
	const message = newUserMessage("Question");
	chatStore.saveMessages(id, [message]);
	expect(saved(id));
	chatStore.saveTree(id, { nodes: [], edges: [], version: 1 });
	expect(saved(id));
	chatStore.appendTurnUsage(id, { id: "turn", messageId: message.id, at, ...stage });
	expect(saved(id));
	chatStore.appendExtractionUsage(id, extraction);
	expect(saved(id));
	const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aV8AAAAASUVORK5CYII=";
	const digest = createHash("sha256").update(Buffer.from(data, "base64")).digest("hex");
	const image = { mimeType: "image/png" as const, data, width: 1, height: 1 };
	chatStore.saveImageSnapshot(id, digest, image);
	expect(saved(id));
	chatStore.saveImageSnapshot(id, digest, image);
	chatStore.saveSettings(id, { model: { provider: "test", id: "model" } });
	const ref = { sessionId: "private", messageCount: 1, fingerprint: "a".repeat(64) };
	chatStore.saveAntigravityResume(id, ref);
	chatStore.saveAntigravityResume(id);
	expect();

	const thread: SideChatThread = {
		id: "side", open: true, createdAt: at,
		anchor: { messageId: message.id, partId: "p", blockIndex: 0, blockText: "Quote" },
		messages: [{ id: "ask", role: "user", text: "How?", at }],
	};
	chatStore.updateSideChats(id, () => [thread]);
	expect(saved(id));
	chatStore.saveSideAntigravityResume(id, thread, undefined, ref);
	chatStore.saveSideAntigravityResume(id, thread, ref);
	expect();
	chatStore.saveSideAntigravityResume(id, thread, undefined, ref, [
		...thread.messages, { id: "reply", role: "assistant", text: "Answer", at },
	]);
	expect(saved(id));
	const holdId = randomUUID();
	clearArchiveHold({ ...chatStore.getChat(id)!, archive: { holdId, importedMessageIds: [message.id], importedJobIds: [] } }, holdId);
	assert.deepEqual(chatStore.getChat(id)?.archive, { importedMessageIds: [message.id], importedJobIds: [] });
	expect();
});

test("running job progress stays quiet; saved results, terminal states and real removals signal the chat", t => {
	const chatId = chatStore.createChat("Jobs").id;
	const expect = observe(t);
	const job = jobStore.createJob({ chatId, kind: "research", toolCallId: "a" });
	jobStore.updateJob(job.id, { activity: "reading" });
	expect();
	jobStore.updateJob(job.id, { result: { text: "saved" } });
	expect(saved(chatId));
	jobStore.updateJob(job.id, { status: "done" });
	expect(saved(chatId));
	const failed = jobStore.createJob({ chatId, kind: "research", toolCallId: "b" });
	jobStore.updateJob(failed.id, { status: "error", error: "failed" });
	expect(saved(chatId));
	assert.equal(jobStore.deleteJobsForChat(chatId), 2);
	expect(saved(chatId));
	assert.equal(jobStore.deleteJobsForChat(chatId), 0);
	assert.equal(jobStore.updateJob(job.id, { status: "done" }), null);
	expect();
});

test("graph appends target distinct sessions; shared rewrites, positions and folders invalidate the graph", t => {
	const expect = observe(t);
	const a = "chat_a", b = "chat_b";
	const provenance = [{ chatId: a, messageId: "one" }, { chatId: b, messageId: "two" }, { chatId: a, messageId: "three" }];
	const node = { id: "n_one", name: "One", statement: "First", aliases: [], createdAt: at, provenance };
	graphStore.appendNode(node);
	expect(saved(a), saved(b));
	graphStore.appendNode({ ...node, id: "n_two", provenance: [] });
	expect(graph);
	graphStore.appendChain({ id: "arg_a", premises: ["n_one"], conclusion: "n_two", createdAt: at, provenance });
	expect(saved(a), saved(b));
	graphStore.appendCheckpoint({ chatId: a, foldedAt: at });
	expect(saved(a));
	graphStore.appendCoverage({ chatId: b, fp: "f".repeat(64), tokens: 1, foldedAt: at });
	expect(saved(b));
	graphStore.writePositions({ n_one: { x: 1, y: 2 } });
	expect(graph);
	sourceOrganizationStore.write({ version: 1, folders: [{ id: "folder", parentId: null, name: "Lessons", createdAt: at }], placements: { [a]: { folderId: "folder" } } });
	expect(graph);
	graphStore.rewriteLedgers({ nodes: [node], chains: [], coverage: [], checkpoints: [] });
	expect(graph);
	graphStore.rewriteLedgers({});
	graphStore.upsertSource({ id: "src_notes", filePath: "notes.txt", importedAt: at });
	graphStore.appendSourceUsage("src_notes", extraction);
	assert.equal(graphStore.deleteSources(new Set(["src_notes"])), 1);
	expect();
});

test("a refused write or deletion emits nothing", async t => {
	const chatId = chatStore.createChat("Before").id;
	const job = jobStore.createJob({ chatId, kind: "research", toolCallId: "blocked" });
	const expect = observe(t);
	const hold = Promise.withResolvers<void>();
	const cut = withArchiveCut(() => hold.promise);
	try {
		assert.throws(() => chatStore.renameChat(chatId, "After"), { code: "workspace_busy" });
		assert.equal(chatStore.deleteChat(chatId), false);
		assert.throws(() => jobStore.updateJob(job.id, { status: "done" }), { code: "workspace_busy" });
		assert.equal(jobStore.deleteJobsForChat(chatId), 0);
		assert.throws(() => graphStore.appendCheckpoint({ chatId, foldedAt: at }), { code: "workspace_busy" });
		assert.throws(() => sourceOrganizationStore.write({ version: 1, folders: [], placements: {} }), { code: "workspace_busy" });
	} finally {
		hold.resolve();
		await cut;
	}
	assert.equal(chatStore.getChat(chatId)?.title, "Before");
	assert.equal(jobStore.getJob(job.id)?.status, "running");
	expect();
});

test("separate bundles isolate identical chat IDs, including hashed subjects and missing hosted scopes", async t => {
	// Force a second module instance as in independently compiled Next routes.
	const other: typeof changes = await import(new URL("../src/store/session-changes.ts?other", import.meta.url).href);
	assert.notEqual(other.onSessionChange, onSessionChange);
	const local = observe(t);
	process.env.LH_OIDC_ISSUER = "https://issuer.invalid";
	t.after(() => { delete process.env.LH_OIDC_ISSUER; });
	const unscoped = observe(t);
	const alice = { sub: "alice" }, bob = { sub: "organization|bob@example.invalid" };
	const chat = runAs(alice, () => chatStore.createChat("Shared id"));
	runAs(bob, () => {
		const { chats } = userPaths();
		mkdirSync(chats, { recursive: true });
		writeFileSync(join(chats, `${chat.id}.json`), JSON.stringify(chat));
	});
	const a = runAs(alice, () => observe(t, other.onSessionChange));
	const b = runAs(bob, () => observe(t));
	sessionChanged(saved(chat.id));
	runAs(alice, () => chatStore.renameChat(chat.id, "Alice's copy"));
	runAs({ sub: userDirectoryName(bob.sub) }, () => chatStore.saveMessages(chat.id, [newUserMessage("Bob's copy")]));
	runAs(bob, () => other.sessionChanged(graph));
	runAs(alice, () => chatStore.deleteChat(chat.id));
	a(saved(chat.id), { kind: "deleted", chatId: chat.id });
	b(saved(chat.id), graph);
	unscoped();
	local();
});

test("a hung owner cannot block a second bundle's detached save after a later cut", { timeout: 10_000 }, async t => {
	process.env.LH_OIDC_CLIENT_ID = "sync-tests";
	process.env.LH_OIDC_ISSUER = "https://issuer.invalid";
	t.after(() => { delete process.env.LH_OIDC_ISSUER; });
	// Load the real runner only after the hosted workspace and data root are isolated.
	const { safeFetchOverride } = await import("../src/agent/tools/safe-fetch.ts");
	const { ensureSyncOrigin } = await import("../src/server/learning-archives/origin.ts");
	const { ensureRecovered } = await import("../src/server/learning-archives/recovery.ts");
	const { peers, remove, update } = await import("../src/server/session-sync/state.ts");
	const runner = await import("../src/server/session-sync/runner.ts");
	const other: typeof runner = await import(new URL("../src/server/session-sync/runner.ts?bundle", import.meta.url).href);
	const alpha = { sub: randomUUID() }, beta = { sub: "issuer/" + randomUUID() };
	const id = randomUUID(), remoteOriginId = randomUUID();
	const key = runAs(beta, workspaceOwner);
	for (const user of [alpha, beta]) await runAs(user, async () => {
		await ensureRecovered();
		await ensureSyncOrigin();
		await update(list => list.push({ id, role: "connector", name: "Laptop", origin: user === alpha ? "https://a.invalid" : "https://b.invalid",
			token: "lhs1_" + "b".repeat(43), remoteOriginId, allow: "both", automatic: "both", shares: [], autoOffer: true }));
	});
	const watching = Promise.withResolvers<void>(), paused = Promise.withResolvers<void>();
	const watches: string[] = [], offers: string[][] = [];
	const contexts: string[] = [];
	safeFetchOverride.current = async (url, init) => {
		const packet = JSON.parse(String(init.body));
		if (packet.op === "watch" || new URL(url).hostname === "a.invalid") {
			if (packet.op === "watch") {
				watches.push(workspaceOwner());
				if (watches.length === 2) watching.resolve();
			} else paused.resolve();
			const { promise, reject } = Promise.withResolvers<Response>();
			init.signal!.addEventListener("abort", () => reject(Error("closed")), { once: true });
			return promise;
		}
		assertWorkspaceWrite();
		contexts.push(workspaceOwner());
		offers.push(packet.offers.map((o: { chatId: string }) => o.chatId));
		return Response.json({ v: 1, op: "exchange", originId: remoteOriginId, offers: [], accepted: [], closed: [], acks: [], allow: "both" });
	};
	t.after(() => { delete safeFetchOverride.current; });
	let published = Promise.withResolvers<void>();
	const rename = fs.renameSync;
	t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
		rename(from, to);
		if (String(to).endsWith("/session-sync.json") && workspaceOwner() === key) {
			const peer = JSON.parse(readFileSync(to, "utf8")).peers[0];
			if (peer?.lastRunAt === new Date().toISOString()) published.resolve();
		}
	});
	t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
	await Promise.all([runner.initializeSessionSync(), other.initializeSessionSync(), watching.promise]);
	t.mock.timers.tick(1);
	await Promise.all([paused.promise, published.promise]);
	await runAs(beta, peers);
	assert.deepEqual(watches.sort(), [key, runAs(alpha, workspaceOwner)].sort());
	assert.ok(runAs(alpha, () => runner.running(id)));
	published = Promise.withResolvers<void>();
	const chat = await runAs(beta, () => withWorkspaceUse(() => chatStore.createChat("After boot")));
	await runAs(beta, () => withArchiveCut(async () => {}));
	runAs(alpha, () => { t.mock.timers.tick(500); t.mock.timers.tick(500); });
	await published.promise;
	assert.equal((await runAs(beta, peers))[0]?.lastResult?.failed, 0);
	assert.deepEqual(contexts, [key, key]);
	assert.deepEqual(offers, [[], [chat.id]]);
	await Promise.all([alpha, beta].map(user => runAs(user, () => remove(id))));
});
