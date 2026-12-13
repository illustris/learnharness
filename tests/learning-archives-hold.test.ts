import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test, type TestContext } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ARCHIVED_CHAT_VERSION, buildProbeHandoffSteer, buildSubagentSteer, type ChatRecord, type SteerMessage } from "../src/core/contracts.ts";
import { newAnswerResult, type LhMessage } from "../src/core/native-messages.ts";
import { subscribe } from "../src/core/event-bus.ts";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-archive-hold-"));
process.env.LH_DATA_DIR = path.join(directory, "data");
process.env.LH_AUTH_FILE = path.join(directory, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");
delete process.env.LH_OIDC_ISSUER;
delete process.env.LH_DESKTOP_SERVER;
delete process.env.LH_DESKTOP_API_SECRET;
after(() => fs.rmSync(directory, { recursive: true, force: true }));

// Static config/server imports would capture the real workspace before isolation.
const { userPaths } = await import("../config.ts");
const { stores: { chatStore, jobStore } } = await import("../src/server/stores.ts");
const { beginTurn, endTurn } = await import("../src/server/turn-liveness.ts");
const { activityFeed } = await import("../src/server/observability.ts");
const {
	automaticFollowUpAllowed, deliverJobResult, discardChatDeliveries, listJobs, recoverStaleJobs,
	registerLiveAgent, resumeImportedDeliveries, setJobRespawn, setTurnRunner, settleSteers, unregisterLiveAgent,
} = await import("../src/server/jobs.ts");
const { archivePresentation, releaseArchiveHold } = await import("../src/server/learning-archives/holds.ts");

const probe: LhMessage[] = [
	{ ...fauxAssistantMessage([fauxToolCall("probe_done", {
		assessment: { strands: [{ strand: "Slopes", assessment: "Knows secants." }] },
	}, { id: "pd" })], { stopReason: "toolUse" }), id: "probe-call" } as LhMessage,
	{ id: "probe-result", role: "toolResult", toolName: "probe_done", toolCallId: "pd", isError: false,
		content: [{ type: "text", text: "Concluded." }], details: { ok: true }, timestamp: 1 },
];
const question = { ...fauxAssistantMessage([fauxToolCall("quiz", {
	type: "check", nodeId: "addition", question: "2 + 2?", correctAnswer: "4", explanation: "Two pairs make four.",
	options: [{ label: "4", value: "4" }, { label: "5", value: "5" }],
}, { id: "q" })], { stopReason: "toolUse" }), id: "question" } as LhMessage;
const answer = newAnswerResult("q", "quiz", {
	kind: "quiz", questionText: "2 + 2?", dontKnow: true, answers: [], answeredAt: new Date().toISOString(),
});

// Advance past a real sweep throttle or idle grace, then drain the pump's promise continuations.
let now = Date.now();
function fixture(t: TestContext, messages: LhMessage[], pending = true) {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: now += 1_000_000 });
	const advance = async (ms = 1000) => { t.mock.timers.tick(ms); await drain(); };
	const sweep = () => { t.mock.timers.tick(31_000); recoverStaleJobs(); };
	const chat = chatStore.createChat("Imported lesson");
	const { id } = chat;
	const holdId = randomUUID();
	const result = { brief: "Saved research", sources: [] };
	const job = pending ? jobStore.createJob({ chatId: id, kind: "research", toolCallId: "research" }) : undefined;
	if (job) jobStore.updateJob(job.id, { status: "done", result, delivery: { kind: "result", status: "pending" } });
	const record: ChatRecord = {
		...chat, messages, version: ARCHIVED_CHAT_VERSION,
		archive: { holdId, importedMessageIds: messages.map(m => m.id), importedJobIds: job ? [job.id] : [] },
	};
	fs.writeFileSync(path.join(userPaths().chats, `${id}.json`), JSON.stringify(record));
	const read = () => chatStore.getChat(id)!;
	const presentation = () => archivePresentation(read());
	const wakes: string[][] = [];
	const spawns: string[] = [];
	setJobRespawn(jobId => spawns.push(jobId));
	setTurnRunner(async (chatId, input) => {
		assert.equal(input.type, "steers");
		wakes.push(input.steers.map(m => m.id));
		chatStore.saveMessages(chatId, [...read().messages, ...input.steers]);
		return 200;
	});
	t.after(() => {
		unregisterLiveAgent(id); endTurn(id); discardChatDeliveries(id);
		jobStore.deleteJobsForChat(id); chatStore.deleteChat(id);
		assert.deepEqual(spawns, [], "terminal imports never replay workers");
	});
	return { id, holdId, read, presentation, advance, sweep, wakes,
		steer: job && buildSubagentSteer(job, result), delivery: () => job && jobStore.getJob(job.id)?.delivery?.status };
}

test("a stale hold token and two tabs cannot bypass the hold or schedule two wakes", async t => {
	const f = fixture(t, probe);
	const { id, holdId } = f;
	assert.deepEqual(f.presentation().archiveHold, { id: holdId, pendingJobs: 1, handoff: true, continuation: false });
	const events: (string | undefined)[] = [];
	t.after(subscribe(event => {
		if (event.type === "record-changed" && event.chatId === id) events.push(f.read().archive?.holdId);
	}));
	const stale = releaseArchiveHold(id, randomUUID());
	assert.equal(stale.status, 412);
	assert.equal((await stale.json()).code, "archive_held");
	assert.equal(releaseArchiveHold("missing", holdId).status, 404);
	resumeImportedDeliveries(id);
	f.sweep(); listJobs(id); activityFeed();
	const pending = deliverJobResult(f.steer!);
	const handed: SteerMessage[] = [];
	const agent = { steer: (m: SteerMessage) => handed.push(m), state: { model: { provider: "faux" } } } as unknown as Parameters<typeof registerLiveAgent>[1];
	assert(beginTurn(id)); registerLiveAgent(id, agent);
	assert.equal(automaticFollowUpAllowed(id, agent), false);
	assert.deepEqual(handed, []);
	unregisterLiveAgent(id); endTurn(id); settleSteers(id, probe);
	await f.advance();
	assert.deepEqual(f.wakes, []);
	assert.deepEqual(events, []);
	assert.equal(f.read().archive?.holdId, holdId);
	assert.equal(f.delivery(), "pending");

	const first = releaseArchiveHold(id, holdId);
	const second = releaseArchiveHold(id, holdId);
	assert.equal(first.status, 200); assert.equal(second.status, 200);
	assert.deepEqual(await first.json(), { released: true, importedMessageIds: probe.map(m => m.id), archiveDeliveryPending: true });
	assert.equal((await second.json()).released, false);
	assert.deepEqual(events, [undefined], "one notification, after the durable clear");
	listJobs(id); activityFeed(); f.sweep(); await f.advance();
	const ids = [buildProbeHandoffSteer(id).id, f.steer!.id];
	assert.deepEqual(f.wakes, [ids], "one planning wake with the handoff first");
	assert.equal(f.delivery(), "delivered");
	await pending;
	assert.deepEqual(f.read().messages.slice(probe.length).map(m => m.id), ids);
	assert.equal(f.presentation().archiveDeliveryPending, false);
	assert(f.presentation().importedMessageIds?.includes(f.steer!.id));
	listJobs(id); f.sweep(); await f.advance();
	assert.deepEqual(f.wakes, [ids]);
});

for (const withJob of [false, true]) test(`restart on either side of release: ${withJob ? "pending job" : "probe without jobs"}`, async t => {
	const f = fixture(t, withJob ? [question, answer] : probe, withJob);
	const { id, holdId } = f;
	// A fresh process opens the held record, then exits after the synchronous
	// clear but before the pump can wake. No queued objects survive into recovery.
	const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
		import assert from 'node:assert/strict';
		import { mock } from 'node:test';
		import { setImmediate } from 'node:timers/promises';
		import { listJobs, recoverStaleJobs, setTurnRunner } from './src/server/jobs.ts';
		import { releaseArchiveHold } from './src/server/learning-archives/holds.ts';
		mock.timers.enable({apis:['setTimeout']});
		let wakes = 0;
		setTurnRunner(async () => { wakes++; return 200; });
		recoverStaleJobs(); listJobs(${JSON.stringify(id)});
		mock.timers.tick(2000); await setImmediate();
		assert.equal(wakes, 0);
		const response = releaseArchiveHold(${JSON.stringify(id)}, ${JSON.stringify(holdId)});
		assert.equal((await response.json()).released, true);
		assert.equal(wakes, 0);
		process.exit(0);
	`], { encoding: "utf8", timeout: 15_000, env: { PATH: process.env.PATH, HOME: directory, NODE_ENV: "test",
		LH_DATA_DIR: process.env.LH_DATA_DIR, LH_AUTH_FILE: process.env.LH_AUTH_FILE } });
	assert.equal(child.status, 0, child.stderr);
	assert.equal(f.read().archive?.holdId, undefined);
	assert.equal(f.presentation().archiveDeliveryPending, true);
	f.sweep(); await f.advance();
	const marker = withJob ? f.steer!.id : buildProbeHandoffSteer(id).id;
	assert.deepEqual(f.wakes, [[marker]], "a sweep alone recovers the released obligation");
	listJobs(id); activityFeed(); f.sweep(); await f.advance();
	assert.deepEqual(f.wakes, [[marker]]);
	assert.equal(f.read().messages.filter(m => m.id === marker).length, 1);
	assert.equal(f.presentation().archiveDeliveryPending, false);
});

test("release restores a pending result, but the quiz and answer turn still gate it", async t => {
	const f = fixture(t, [question]);
	assert.equal(releaseArchiveHold(f.id, f.holdId).status, 200);
	f.sweep(); await f.advance();
	assert.deepEqual(f.wakes, []);
	assert.equal(f.delivery(), "pending");
	assert(beginTurn(f.id));
	chatStore.saveMessages(f.id, [question, answer]);
	await f.advance(); await f.advance();
	assert.deepEqual(f.wakes, []);
	endTurn(f.id);
	await f.advance(); await f.advance();
	assert.deepEqual(f.wakes, [[f.steer!.id]]);
	assert.deepEqual(f.read().messages.map(m => m.id), [question.id, answer.id, f.steer!.id]);
	assert.equal(f.delivery(), "delivered");
});

test("a continuation without a job is left to the initiating client", async t => {
	const f = fixture(t, [question, answer], false);
	assert.equal(f.presentation().archiveHold?.continuation, true);
	const response = await releaseArchiveHold(f.id, f.holdId).json();
	assert.equal(response.released, true);
	assert.equal(response.archiveDeliveryPending, false);
	listJobs(f.id); f.sweep(); await f.advance();
	assert.deepEqual(f.wakes, []);
	assert.equal(f.read().messages.at(-1)?.id, answer.id);
});

test("release does not authorize background use or acknowledge a refused wake", async t => {
	const f = fixture(t, [question, answer]);
	chatStore.saveSettings(f.id, { model: { provider: "chatgpt", id: "gpt-5" } });
	assert.equal(f.presentation().archiveHold?.continuation, true);
	const response = await releaseArchiveHold(f.id, f.holdId).json();
	assert.equal(response.archiveDeliveryPending, true);
	assert.equal(automaticFollowUpAllowed(f.id), false);
	f.sweep(); await f.advance();
	assert.deepEqual(f.wakes, []);
	assert.equal(f.delivery(), "pending");
	chatStore.saveSettings(f.id, { model: { provider: "openai", id: "gpt-5" } });
	let attempts = 0;
	setTurnRunner(async () => { attempts++; return 503; });
	f.sweep(); await f.advance(); f.sweep(); await f.advance();
	assert.equal(attempts, 1, "no repeated automatic starts after failure");
	assert.equal(f.delivery(), "pending");
	assert.equal(f.presentation().archiveDeliveryPending, true);
	assert.equal(f.read().messages.at(-1)?.id, answer.id);
});

test("failed clear leaves the probe held; only a successful retry starts a wake without polling", async t => {
	const f = fixture(t, probe, false);
	const original = fs.renameSync;
	const file = path.join(userPaths().chats, `${f.id}.json`);
	const rename = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
		if (to === file) throw new Error("Fixture release failure");
		original(from, to);
	});
	assert.throws(() => releaseArchiveHold(f.id, f.holdId), /Fixture release failure/);
	rename.mock.restore();
	await f.advance();
	assert.equal(f.read().archive?.holdId, f.holdId);
	assert.deepEqual(f.wakes, []);
	assert.equal((await releaseArchiveHold(f.id, f.holdId).json()).released, true);
	await f.advance();
	assert.deepEqual(f.wakes, [[buildProbeHandoffSteer(f.id).id]]);
	assert.equal(f.presentation().archiveDeliveryPending, false);
});

test("release alone starts a pending result; reconnect during startup cannot duplicate it", async t => {
	const f = fixture(t, [question, answer]);
	const { promise: startup, resolve: accept } = Promise.withResolvers<void>();
	setTurnRunner(async (id, input) => {
		assert.equal(input.type, "steers");
		f.wakes.push(input.steers.map(m => m.id));
		await startup;
		chatStore.saveMessages(id, [...f.read().messages, ...input.steers]);
		return 200;
	});
	const first = await releaseArchiveHold(f.id, f.holdId).json();
	assert.equal(first.released, true);
	assert.equal(first.archiveDeliveryPending, true);
	await f.advance();
	assert.deepEqual(f.wakes, [[f.steer!.id]]);
	const second = await releaseArchiveHold(f.id, f.holdId).json();
	assert.equal(second.released, false);
	assert.equal(second.archiveDeliveryPending, true);
	listJobs(f.id); f.sweep(); await f.advance();
	assert.equal(f.delivery(), "pending");
	accept(); await drain();
	f.sweep(); await f.advance();
	assert.deepEqual(f.wakes, [[f.steer!.id]]);
	assert.equal(f.delivery(), "delivered");
	assert.equal(f.presentation().archiveDeliveryPending, false);
});
