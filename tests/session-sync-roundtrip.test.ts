import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall, type ToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import type { UserPaths } from "../config.ts";
import type { ChatRecord, GraphNode, JobRecord } from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import type { Share } from "../src/store/session-sync.ts";
import type { Transfer } from "../src/server/session-sync/archive.ts";

// Isolate config before importing any store, plugin or server module.
const root = mkdtempSync(join(tmpdir(), "lh-sync-roundtrip-"));
process.env.LH_DATA_DIR = root;
process.env.LH_AUTH_FILE = join(root, "auth.json");
writeFileSync(process.env.LH_AUTH_FILE, "{}");
process.env.LH_OIDC_ISSUER = "https://issuer.invalid/sync";
process.env.LH_OIDC_CLIENT_ID = "sync-tests";
delete process.env.LH_OIDC_STATE_KEY;
delete process.env.LH_DESKTOP_SERVER;
delete process.env.LH_DESKTOP_API_SECRET;
const fetch = globalThis.fetch;
let requests = 0;
globalThis.fetch = async () => { requests++; throw Error("Unexpected network request"); };
after(() => {
	globalThis.fetch = fetch;
	rmSync(root, { recursive: true, force: true });
	assert.equal(requests, 0, "no inference, extraction or suggestions during sync");
});

const { userPaths, positionsFile, sourcesFile, sourceOrganizationFile } = await import("../config.ts");
const { runAs } = await import("../src/core/user-context.ts");
const { workspaceOwner } = await import("../src/core/workspace-use.ts");
const { subscribe } = await import("../src/core/event-bus.ts");
const { CURRENT_CHAT_VERSION, ARCHIVED_CHAT_VERSION, buildSubagentSteer } = await import("../src/core/contracts.ts");
const { activeProblemOf, danglingQuestionOf, newUserMessage } = await import("../src/core/native-messages.ts");
const { sideConversationEntries } = await import("../src/core/side-chat.ts");
const { coverageSlots } = await import("../src/core/coverage.ts");
const { archiveCanonical } = await import("../src/core/learning-archives.ts");
const { stores: { chatStore, graphStore, jobStore } } = await import("../src/server/stores.ts");
const { automaticFollowUpAllowed, recoverStaleJobs } = await import("../src/server/jobs.ts");
const { readGraph } = await import("../src/store/learning-archives/graph.ts");
const { digest } = await import("../src/store/learning-archives/records.ts");
const { readArchive } = await import("../src/server/learning-archives/codec.ts");
const { archivePresentation } = await import("../src/server/learning-archives/holds.ts");
const { discard } = await import("../src/server/learning-archives/operations.ts");
const { ensureSyncOrigin } = await import("../src/server/learning-archives/origin.ts");
const { branchKey } = await import("../src/server/learning-archives/receipts.ts");
const { ensureRecovered } = await import("../src/server/learning-archives/recovery.ts");
const { issue, peers, update } = await import("../src/server/session-sync/state.ts");
const { installAutomaticSink } = await import("../src/server/session-sync/signals.ts");
const { freeze, stageUpload, receive, acknowledge } = await import("../src/server/session-sync/archive.ts");

type User = UserPaths & { sub: string; originId: string };
type Side = User & { ref(id: string): Transfer };
type Packet = { file: string; size: number; deliveryId: string; revision: string };
const at = "2026-01-01T00:00:00.000Z";
const signal = new AbortController().signal;
function save(file: string, data: unknown) {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, JSON.stringify(data));
}
function put(user: User, record: ChatRecord) { save(join(user.chats, `${record.id}.json`), record); }
function chat(user: User, id: string) {
	const record = runAs(user, () => chatStore.getChat(id));
	assert.ok(record, id);
	return record;
}
function lesson(id: string, messages: LhMessage[] = [newUserMessage("Teach addition"), { ...fauxAssistantMessage("A pair has two members."), id: "prose" }]): ChatRecord {
	return { id, version: CURRENT_CHAT_VERSION, kind: "teach", title: `Lesson ${id}`, createdAt: at, updatedAt: at, messages };
}
function fact(id: string, statement: string, chatId: string, messageId = "prose"): GraphNode {
	return { id, statement, name: `Fact ${id}`, createdAt: at, aliases: [], provenance: [{ chatId, messageId }] };
}
async function owner(): Promise<User> {
	const sub = randomUUID();
	return runAs({ sub }, async () => {
		const paths = userPaths();
		writeFileSync(paths.authFile, "{}");
		await ensureRecovered();
		return { ...paths, sub, originId: await ensureSyncOrigin() };
	});
}
// Start after bilateral consent. Each direction uses the same real archive adapter,
// replacing only the HTTPS hop with a copy between private staging directories.
async function pair(...records: ChatRecord[]) {
	const a = await owner(), b = await owner();
	for (const record of records) put(a, record);
	const shares: Share[] = records.map(record => ({ offerId: randomUUID(), chatId: record.id, title: record.title,
		identity: branchKey(record), source: "connector", state: "accepted", present: true }));
	const offer = (id: string) => shares.find(s => s.chatId === id)!.offerId;
	const token = await runAs(b, () => issue("Laptop", "both"));
	const hostId = await runAs(b, () => update(list => {
		const host = list[0]!;
		host.remoteOriginId = a.originId;
		host.shares = shares.map(s => ({ ...s, present: false }));
		return host.id;
	}));
	const peerId = randomUUID();
	await runAs(a, () => update(list => list.push({ id: peerId, name: "Host", role: "connector", token, allow: "both",
		origin: "https://host.invalid", remoteOriginId: b.originId, automatic: "off", shares })));
	const local: Side = { ...a, ref: id => ({ peerId, offerId: offer(id), originId: b.originId }) };
	const host: Side = { ...b, ref: id => ({ peerId: hostId, offerId: offer(id), originId: a.originId, token }) };
	return { local, host };
}
async function share(side: Side, id: string) {
	return (await runAs(side, peers))[0]!.shares.find(s => s.chatId === id)!;
}
function publications(t: TestContext, side: Side) {
	const events: string[] = [];
	t.after(runAs(side, () => subscribe(event => events.push(event.type))));
	return events;
}
async function deliver(to: Side, id: string, packet: Packet) {
	await runAs(to, async () => {
		const op = await stageUpload(packet.size);
		try {
			copyFileSync(packet.file, op.file);
			op.offset = op.size;
			await receive(to.ref(id), op, packet.deliveryId, packet.revision, signal);
		} finally { await discard(op); }
	});
}
async function send(from: Side, to: Side, id: string, inspect?: (packet: Packet) => Promise<void>) {
	const ref = from.ref(id);
	const packet = await runAs(from, () => freeze(ref, signal));
	assert.ok(packet, `Expected changed archive for ${id}`);
	try {
		await inspect?.(packet);
		await deliver(to, id, packet);
		await runAs(from, () => acknowledge(ref, packet.deliveryId));
	} finally { await runAs(from, () => packet.dispose()); }
}
async function unchanged(side: Side, id: string) {
	const packet = await runAs(side, () => freeze(side.ref(id), signal));
	if (packet) {
		await runAs(side, () => packet.dispose());
		assert.fail(`Unexpected archive for unchanged session ${id}`);
	}
}
async function decode(packet: Packet, source: Side, id: string) {
	const { manifest, records } = await readArchive(packet.file, mkdtempSync(join(root, "inspect-")), signal);
	assert.equal(manifest.originId, source.originId);
	assert.equal(manifest.scope, "sessions");
	assert.equal(packet.revision, digest(archiveCanonical(manifest.entries)));
	assert.deepEqual(records.filter(r => r.kind === "chat").map(r => r.id), [id]);
	const text = [JSON.stringify(manifest), ...records.map(r => readFileSync(r.file, "utf8"))].join("\n");
	assert.ok(!text.includes(source.sub));
	assert.ok(!text.includes("lhs1_"), "no peer credentials in the native archive");
	assert.doesNotMatch(text, /PRIVATE_|chat_private|src_private|n_private|arg_private|antigravityResume|importedMessageIds|holdId|thinkingLevel/);
	return { records, graph: await readGraph(records) };
}
function call(id: string, name: string, args: ToolCall["arguments"]): LhMessage {
	return { ...fauxAssistantMessage([fauxToolCall(name, args, { id })], { stopReason: "toolUse" }), id: `ask_${id}` };
}
function reply(id: string, name: string, details: ToolResultMessage["details"], text = "OK"): LhMessage {
	return { role: "toolResult", id: `reply_${id}`, toolCallId: id, toolName: name, timestamp: 1, isError: false, content: [{ type: "text", text }], details };
}
const pose = { statement: "Combine two pairs", mode: "recall", target: ["n_pair"], modelSolution: "Four" };
function practice(): ChatRecord {
	return { ...lesson("chat_practice", [newUserMessage("Try one"), call("pose", "problem", pose), reply("pose", "problem", null)]), kind: "practice" };
}

test("native lessons include processed images, side conversations and held research, never local bindings or another session", async t => {
	const png = { data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", width: 1, height: 1, mimeType: "image/png" as const };
	const snapshotId = createHash("sha256").update(Buffer.from(png.data, "base64")).digest("hex");
	const path = join(root, "pairs.png");
	writeFileSync(path, "PRIVATE_ORIGINAL_BYTES");
	const tree = { version: 1, nodes: [{ id: "sum", title: "Addition", summary: "Count pairs" }], edges: [] };
	const prose = "A pair has two members.";
	const id = "chat_teach";
	const job: JobRecord = { id: "job_pairs", kind: "research", chatId: id, toolCallId: "look", status: "done", activity: "finished",
		createdAt: at, updatedAt: at, result: { brief: "Two pairs", sources: [] }, delivery: { kind: "result", status: "pending" } };
	const record = lesson(id, [newUserMessage("Teach addition"), call("plan", "plan_init", tree), reply("plan", "plan_init", { tree }),
		call("show", "show_image", { path }), reply("show", "show_image", { path, snapshotId, mimeType: png.mimeType, width: 1, height: 1 }),
		{ ...fauxAssistantMessage(prose), id: "prose" }]);
	record.tree = tree;
	record.imageSnapshots = { [snapshotId]: png };
	record.settings = { model: { provider: "PRIVATE_PROVIDER", id: "PRIVATE_MODEL" }, thinkingLevel: "high" };
	record.sideChats = [{ id: "side_prose", open: true, createdAt: at, anchor: { messageId: "prose", partId: "prose-t0", blockIndex: 0, blockText: prose },
		messages: [{ id: "aside", role: "user", text: "Example?", at }, { id: "helper", role: "assistant", text: "Two shoes.", at }] }];
	record.messages.push(...sideConversationEntries(record), call("look", "research", {}), reply("look", "research", null, `Dispatched (job ${job.id}).`),
		call("check", "quiz", { question: "Two plus two?", type: "check", nodeId: "sum", options: [{ label: "Four" }, { label: "Five" }], correctAnswer: "Four", explanation: "Count pairs." }));
	const usage = { model: "historical:lesson", steps: [{ inputTokens: 21, outputTokens: 7, cacheReadTokens: 3, cacheWriteTokens: 4, reasoningTokens: 2 }] };
	record.turns = ["prose", "helper"].map(messageId => ({ ...usage, id: `turn_${messageId}`, messageId, at }));
	record.extractions = [{ startedAt: 3, at, durationMs: 5, stages: { extractor: usage, auditor: usage } }];
	const drill = practice();
	const { local, host } = await pair(record, drill);
	const resume = { sessionId: "PRIVATE_RESUME", fingerprint: "a".repeat(64), messageCount: 1 };
	save(join(local.chats, `${id}.json`), { ...record, antigravityResume: resume, sideChats: record.sideChats.map(thread => ({ ...thread, antigravityResume: resume })) });
	save(join(local.jobs, `${job.id}.json`), job);
	put(local, lesson("chat_private", [newUserMessage("PRIVATE_CHAT")]));
	save(join(local.jobs, "job_private.json"), { ...job, id: "job_private", chatId: "chat_private", activity: "PRIVATE_JOB" });
	save(local.authFile, { key: "PRIVATE_API_KEY" });
	const target = fact("n_pair", "A pair is two", "chat_private");
	runAs(local, () => graphStore.appendNode({ ...target, aliases: ["PRIVATE_ALIAS"] }));
	const events = publications(t, host);
	let held: string | undefined;
	await send(local, host, id, async packet => {
		const { records, graph } = await decode(packet, local, id);
		assert.deepEqual(graph.nodes, []);
		assert.deepEqual(records.filter(r => r.kind === "job").map(r => r.id), [job.id]);
		const portable = JSON.parse(readFileSync(records.find(r => r.kind === "chat")!.file, "utf8"));
		assert.equal(portable.settings, undefined);
		assert.deepEqual(portable.imageSnapshots, record.imageSnapshots);
		// A retry after a lost response must neither re-publish nor replace the hold.
		await deliver(host, id, packet);
		held = chat(host, id).archive?.holdId;
		assert.ok(held);
	});
	const restored = chat(host, id);
	assert.equal(restored.version, ARCHIVED_CHAT_VERSION);
	assert.equal(restored.settings, undefined);
	assert.deepEqual(restored.messages, chat(local, id).messages);
	assert.deepEqual(restored.sideChats, record.sideChats);
	assert.deepEqual(restored.tree, tree);
	assert.deepEqual(restored.imageSnapshots, record.imageSnapshots);
	assert.deepEqual(restored.turns, record.turns);
	assert.deepEqual(restored.extractions, record.extractions);
	assert.equal(danglingQuestionOf(restored.messages)?.toolCallId, "check");
	assert.deepEqual(readdirSync(host.chats), [`${id}.json`]);
	assert.deepEqual(readdirSync(host.jobs), [`${job.id}.json`]);
	assert.equal(events.filter(e => e === "workspace-imported").length, 1);
	assert.equal(events.filter(e => e === "jobs-changed").length, 1);
	await send(local, host, drill.id, async packet => {
		const { records, graph } = await decode(packet, local, drill.id);
		assert.ok(!records.some(r => r.kind === "job"));
		assert.deepEqual(graph.nodes, [{ ...target, provenance: [] }]);
	});
	const copy = chat(host, drill.id);
	assert.equal(copy.kind, "practice");
	assert.deepEqual(activeProblemOf(copy.messages), { toolCallId: "pose", input: pose });
	assert.deepEqual(readdirSync(host.chats).sort(), [`${drill.id}.json`, `${id}.json`]);
	await unchanged(local, id);
	await unchanged(host, id);
	runAs(host, () => {
		recoverStaleJobs();
		assert.equal(automaticFollowUpAllowed(id), false);
		const presentation = archivePresentation(chat(host, id));
		assert.equal(presentation.archiveHold?.id, held);
		assert.equal(presentation.archiveHold?.pendingJobs, 1);
		assert.equal(presentation.archiveDeliveryPending, true);
		assert.deepEqual(jobStore.getJob(job.id), job);
	});
});

test("recovering a missing terminal job file changes the revision without changing the transcript or delivering it twice", async t => {
	const id = "chat_research";
	const result = { brief: "Two shoes make a pair", sources: [] };
	const job: JobRecord = { id: "job_old", kind: "research", chatId: id, toolCallId: "look", status: "done", activity: "finished",
		createdAt: at, updatedAt: at, result, delivery: { kind: "result", status: "delivered" } };
	const record = lesson(id, [newUserMessage("Give an example"), call("look", "research", {}), reply("look", "research", null, `Dispatched (job ${job.id}).`),
		buildSubagentSteer(job, result), { ...fauxAssistantMessage("Two shoes."), id: "answer" }]);
	const { local, host } = await pair(record);
	await send(local, host, id);
	const before = chat(host, id);
	assert.ok(!runAs(host, () => jobStore.getJob(job.id)));
	const events = publications(t, host);
	save(join(local.jobs, `${job.id}.json`), job);
	await send(local, host, id);
	assert.deepEqual(runAs(host, () => jobStore.getJob(job.id)), job);
	assert.deepEqual(chat(host, id).messages, before.messages);
	assert.equal(chat(host, id).archive?.holdId, undefined);
	assert.equal(events.filter(e => e === "jobs-changed").length, 1);
	await unchanged(local, id);
	await unchanged(host, id);
});

test("one-chat graph closure advances even behind a longer transcript, and mixed assertions do not echo back", async t => {
	const id = "chat_math", record = lesson(id);
	const { local, host } = await pair(record);
	put(local, lesson("chat_private", [newUserMessage("PRIVATE_LESSON")]));
	const a = { chatId: id, messageId: "prose" }, other = { chatId: "chat_private", messageId: "elsewhere" };
	const pairNode = { ...fact("n_pair", "A pair is two", id), aliases: ["PRIVATE_MIXED_ALIAS"], provenance: [a, other] };
	const dependency = { ...fact("n_unit", "A unit is one", "src_private", ""), aliases: ["PRIVATE_ALIAS"] };
	const sum = fact("n_sum", "Two units make a pair", id);
	const unrelated = fact("n_private", "PRIVATE_NEIGHBOUR", "src_private", "");
	const chain = { id: "arg_pair", premises: [pairNode.id, dependency.id], conclusion: sum.id, createdAt: at, provenance: [a, other] };
	const privateChain = { ...chain, id: "arg_private", premises: [unrelated.id], provenance: [other] };
	const nodes = [pairNode, dependency, sum, unrelated];
	const selected = [{ ...pairNode, aliases: [], provenance: [a] }, { ...dependency, aliases: [], provenance: [] }, sum];
	const checkpoint = { chatId: id, foldedAt: at };
	const slot = coverageSlots(record.messages).find(s => s.message.id === a.messageId)!;
	const covered = { ...checkpoint, fp: slot.fp, tokens: slot.tokens };
	runAs(local, () => graphStore.rewriteLedgers({ nodes, chains: [chain, privateChain], checkpoints: [checkpoint, { ...checkpoint, chatId: "src_private" }],
		coverage: [{ ...covered, chatId: "chat_private" }] }));
	const folder = { id: "folder_parent", name: "Math", parentId: null, createdAt: at };
	const child = { ...folder, id: "folder_child", name: "Addition", parentId: folder.id };
	const placements = { [id]: { folderId: child.id } };
	save(sourceOrganizationFile(local.data), { version: 1, folders: [{ ...folder, importPath: "PRIVATE_IMPORT" }, child,
		{ ...folder, id: "folder_else", name: "PRIVATE_FOLDER" }], placements: { ...placements, src_private: { folderId: folder.id } } });
	save(sourcesFile(local.data), { src_private: { id: "src_private", importedAt: at, filePath: "PRIVATE_NOTE.md" } });
	const point = { x: 4, y: -3 }, positions = { n_pair: point, arg_pair: point };
	save(positionsFile(local.data), { updatedAt: at, positions: { ...positions, n_private: point } });
	const existing = fact("n_local", " A pair IS two ", "chat_else");
	runAs(host, () => graphStore.appendNode(existing));
	const received = publications(t, host), returned = publications(t, local);
	await send(local, host, id, async packet => {
		const { graph } = await decode(packet, local, id);
		assert.deepEqual(graph.nodes, selected);
		assert.deepEqual(graph.chains, [{ ...chain, provenance: [a] }]);
		assert.deepEqual(graph.sessions, [checkpoint]);
		assert.deepEqual(graph.coverage, []);
		assert.deepEqual(graph.organization, { version: 1, folders: [folder, child], placements });
		assert.deepEqual(graph.positions, { updatedAt: at, positions });
	});
	runAs(host, () => {
		assert.deepEqual(graphStore.readNodes(), [existing, ...selected]);
		assert.deepEqual(graphStore.readChains(), [{ ...chain, provenance: [a] }]);
		assert.deepEqual(graphStore.readCheckpoints(), [checkpoint]);
		assert.deepEqual(graphStore.readPositions(), positions);
	});
	assert.deepEqual(JSON.parse(readFileSync(sourceOrganizationFile(host.data), "utf8")), { version: 1, folders: [folder, child], placements });
	await unchanged(local, id);
	const ahead = chat(host, id);
	ahead.messages.push(newUserMessage("And two pairs?"), { ...fauxAssistantMessage("Four."), id: "later" });
	put(host, ahead);
	const saved = chat(host, id);
	const extra = fact("n_even", "Pairs contain an even number", id);
	const reverse = fact("n_four", "Two pairs make four", id, "later");
	runAs(host, () => graphStore.appendNode(reverse));
	runAs(local, () => { graphStore.appendNode(extra); graphStore.appendCoverage(covered); });
	received.length = 0;
	await send(local, host, id);
	assert.deepEqual(chat(host, id), saved, "a graph-only publication cannot roll back or reinstall the longer session");
	assert.deepEqual(runAs(host, () => graphStore.readCoverage()), [covered]);
	assert.deepEqual(runAs(host, () => graphStore.readNodes()), [existing, ...selected, reverse, extra]);
	assert.equal(received.filter(e => e === "workspace-imported").length, 1);
	assert.ok(!received.includes("record-changed"));
	await send(host, local, id, async packet => { await decode(packet, host, id); });
	assert.deepEqual(chat(local, id).messages, saved.messages);
	assert.deepEqual(runAs(local, () => graphStore.readNodes()), [...nodes, extra, reverse]);
	assert.deepEqual(runAs(local, () => graphStore.readChains()), [chain, privateChain]);
	assert.equal(returned.filter(e => e === "workspace-imported").length, 1);
	// The two independent rows arrived in opposite orders. One final comparison
	// is legitimate, but must not append the trimmed alias/point subsets again.
	received.length = returned.length = 0;
	await send(local, host, id);
	await unchanged(host, id);
	await unchanged(local, id);
	assert.deepEqual(received, []);
	assert.deepEqual(returned, []);
	assert.deepEqual(runAs(host, () => graphStore.readNodes()), [existing, ...selected, reverse, extra]);
	assert.deepEqual(runAs(host, () => graphStore.readChains()), [{ ...chain, provenance: [a] }]);
	assert.deepEqual(runAs(host, () => graphStore.readCoverage()), [covered]);
});

test("acknowledgments describe frozen bytes, reverse metadata advances without a timestamp bump and pins stay local", async () => {
	const id = "chat_rename";
	const { local, host } = await pair(lesson(id));
	const laptop = { model: { provider: "PRIVATE_LAPTOP", id: "offline" }, thinkingLevel: "low" as const };
	const server = { model: { provider: "PRIVATE_HOST", id: "remote" }, thinkingLevel: "high" as const };
	await send(local, host, id, async packet => {
		put(local, { ...chat(local, id), title: "Edited during upload", settings: laptop });
		await runAs(local, () => acknowledge(local.ref(id), randomUUID()));
		assert.equal((await share(local, id)).pending?.deliveryId, packet.deliveryId);
		assert.equal((await share(local, id)).clean, undefined);
	});
	assert.equal(chat(host, id).title, `Lesson ${id}`);
	put(host, { ...chat(host, id), settings: server });
	await unchanged(host, id);
	await send(local, host, id, async packet => { await decode(packet, local, id); });
	assert.equal(chat(host, id).title, "Edited during upload");
	assert.deepEqual(chat(host, id).settings, server);
	put(host, { ...chat(host, id), title: "Renamed on the host" });
	await send(host, local, id, async packet => { await decode(packet, host, id); });
	assert.equal(chat(local, id).title, "Renamed on the host");
	assert.equal(chat(local, id).updatedAt, at);
	assert.deepEqual(chat(local, id).settings, laptop);
	put(local, { ...chat(local, id), settings: { thinkingLevel: "medium" } });
	await unchanged(local, id);
	await unchanged(host, id);
});

test("independent edits with equal identity stop only the divergent offers, without publishing their graph or forking", async t => {
	const ids = ["chat_history", "chat_title"], good = "chat_other";
	const { local, host } = await pair(...[...ids, good].map(id => lesson(id)));
	for (const id of [...ids, good]) await send(local, host, id);
	const events = publications(t, host);
	for (const [side, label] of [[local, "Laptop"], [host, "Host"]] as const) {
		for (const id of ids) {
			const changed = chat(side, id);
			if (id === "chat_history") changed.messages.push(newUserMessage(`${label} question`), { ...fauxAssistantMessage(`${label} answer`), id: "reply" });
			else changed.title = `${label} title`;
			put(side, changed);
			runAs(side, () => graphStore.appendNode(fact(`n_${label}_${id}`, `${label} evidence`, id)));
		}
	}
	const before = (side: Side) => ({ chats: ids.map(id => chat(side, id)), nodes: runAs(side, () => graphStore.readNodes()), files: readdirSync(side.chats).sort() });
	const left = before(local), right = before(host);
	for (const id of ids) {
		assert.equal(branchKey(chat(local, id)), branchKey(chat(host, id)));
		await assert.rejects(send(local, host, id), { code: "session_conflict" });
		const stopped = await share(host, id);
		assert.equal(stopped.state, "conflict");
		assert.equal(stopped.base, undefined);
		assert.equal(stopped.clean, undefined);
		assert.equal(stopped.received, undefined);
	}
	assert.deepEqual(events, ids.map(() => "session-sync-changed"));
	assert.deepEqual(before(local), left);
	assert.deepEqual(before(host), right);
	const other = chat(local, good);
	other.messages.push(newUserMessage("Another example?"), { ...fauxAssistantMessage("Two shoes."), id: "shoes" });
	put(local, other);
	await send(local, host, good);
	assert.equal((await share(host, good)).state, "accepted");
	assert.deepEqual(chat(host, good).messages, chat(local, good).messages);
	assert.deepEqual(before(host), right);
});

test("a lesson that looked up another shared lesson keeps that reference in both directions", async () => {
	const first = lesson("chat_first");
	const second = lesson("chat_second", [newUserMessage("What did we cover?"), call("list", "list_propositions", { session: first.id }), reply("list", "list_propositions", null),
		{ ...fauxAssistantMessage("Addition."), id: "summary" }]);
	const { local, host } = await pair(first, second);
	for (const { id } of [first, second]) await send(local, host, id);
	assert.deepEqual(chat(host, second.id).messages, second.messages);
	const answered = chat(host, second.id);
	answered.messages.push({ ...fauxAssistantMessage("We covered addition."), id: "answer" });
	put(host, answered);
	await send(host, local, second.id);
	assert.deepEqual(chat(local, second.id).messages, answered.messages);
	for (const side of [local, host]) assert.equal((await share(side, second.id)).state, "accepted");
});

test("an occupied practice target cannot silently remap the native problem to a new graph identity", async t => {
	const drill = practice();
	const { local, host } = await pair(drill);
	const existing = fact("n_pair", "Two unrelated objects", "chat_else");
	runAs(host, () => graphStore.appendNode(existing));
	runAs(local, () => graphStore.appendNode(fact("n_pair", "A pair is two", drill.id, "ask_pose")));
	const events = publications(t, host);
	await assert.rejects(send(local, host, drill.id), { code: "session_conflict" });
	assert.equal((await share(host, drill.id)).state, "conflict");
	assert.ok(!runAs(host, () => chatStore.getChat(drill.id)));
	assert.deepEqual(runAs(host, () => graphStore.readNodes()), [existing]);
	assert.deepEqual(events, ["session-sync-changed"]);
});

test("committed session and graph changes wake another accepted link, never their source or a replay", async t => {
	const id = "chat_forward", record = lesson(id);
	const { local, host } = await pair(record);
	await send(local, host, id);
	const other = await owner(), peerId = randomUUID(), offerId = randomUUID();
	const token = await runAs(other, () => issue("Laptop", "push"));
	await runAs(local, () => update(list => {
		const source = list[0]!;
		assert.ok(source.role === "connector");
		source.automatic = "both";
		list.push({ id: peerId, name: "Other", role: "connector", token, allow: "push", automatic: "push",
			origin: "https://other.invalid", remoteOriginId: other.originId,
			shares: [{ offerId, chatId: id, title: record.title, identity: branchKey(record), source: "connector", state: "accepted", present: true }] });
	}));
	const key = runAs(local, workspaceOwner), modes = new Map<string, string>();
	const wakes: [string, string[] | null][] = [];
	installAutomaticSink({
		configure(owner, peer, mode) { if (owner === key) modes.set(peer, mode); },
		wake(owner, peer, hint) { if (owner === key) wakes.push([peer, hint && [...hint]]); },
	});
	assert.deepEqual(modes, new Map([[local.ref(id).peerId, "both"], [peerId, "push"]]));
	const events = publications(t, local);
	put(host, { ...chat(host, id), title: "Updated elsewhere" });
	await send(host, local, id, async packet => {
		assert.deepEqual(wakes, [], "staging is not publication");
		await deliver(local, id, packet);
		assert.equal(chat(local, id).title, "Updated elsewhere");
		assert.deepEqual(wakes.splice(0), [[peerId, [offerId]]]);
	});
	assert.deepEqual(wakes, [], "delivery retry after a lost acknowledgement");
	events.length = 0;
	const node = fact("n_two", "A pair is two", id);
	runAs(host, () => graphStore.appendNode(node));
	await send(host, local, id, async packet => {
		await deliver(local, id, packet);
		assert.deepEqual(wakes.splice(0), [[peerId, null]], "graph publication requires full reconciliation");
		// A fresh delivery ID also exercises the planner's no-op path, not just received-ID deduplication.
		await deliver(local, id, { ...packet, deliveryId: randomUUID() });
	});
	assert.deepEqual(wakes, []);
	assert.equal(events.filter(event => event === "workspace-imported").length, 1);
	assert.ok(!events.includes("record-changed"));
	assert.deepEqual(runAs(local, () => graphStore.readNodes()), [node]);
});
