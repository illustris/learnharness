import { assertWorkspaceWrite, blockWorkspace, withArchiveCut, withWorkspaceUse } from "../src/core/workspace-use.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test, type TestContext } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ARCHIVED_CHAT_VERSION, buildProbeHandoffSteer, buildSubagentSteer, type ChatRecord } from "../src/core/contracts.ts";
import { newUserSteer, type LhMessage } from "../src/core/native-messages.ts";
import { runAs, scopedUserTag } from "../src/core/user-context.ts";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-archive-queues-"));
process.env.LH_DATA_DIR = path.join(directory, "data");
process.env.LH_AUTH_FILE = path.join(directory, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");
process.env.LH_OIDC_ISSUER = "https://issuer.invalid";
process.env.LH_OIDC_CLIENT_ID = "learnharness";
delete process.env.LH_DESKTOP_SERVER;
delete process.env.LH_DESKTOP_API_SECRET;
after(() => fs.rmSync(directory, { recursive: true, force: true }));

// Static config/server imports would capture the real data root before isolation.
const { userPaths } = await import("../config.ts");
const { stores: { chatStore, jobStore } } = await import("../src/server/stores.ts");
const {
	archiveDeliveryBusy, deliverJobResult, discardChatDeliveries, listJobs, recoverAllUsers, recoverStaleJobs,
	registerLiveAgent, resumeImportedDeliveries, setJobRespawn, setPluginJobRecovery, setTurnRunner,
	steerLiveChat, unregisterLiveAgent,
} = await import("../src/server/jobs.ts");

function clock(t: TestContext) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	return async (ms = 1000) => { t.mock.timers.tick(ms); await drain(); };
}

function pending(chatId: string) {
	const result = { brief: `Result for ${scopedUserTag()}`, sources: [] };
	const created = jobStore.createJob({ chatId, kind: "research", toolCallId: "work" });
	const job = jobStore.updateJob(created.id, { result, status: "done", delivery: { kind: "result", status: "pending" } })!;
	return { job, steer: buildSubagentSteer(job, result) };
}

function install(chat: ChatRecord) {
	const root = userPaths().chats;
	fs.mkdirSync(root, { recursive: true });
	fs.writeFileSync(path.join(root, `${chat.id}.json`), JSON.stringify(chat));
}

function batch(name: string): LhMessage[] {
	return [
		{ ...fauxAssistantMessage([fauxToolCall(name, {}, { id: "call" })], { stopReason: "toolUse" }), id: "owner" } as LhMessage,
		{ role: "toolResult", id: "result", toolName: name, toolCallId: "call", isError: false,
			content: [{ type: "text", text: "Complete" }], details: { ok: true }, timestamp: 1 },
	];
}

test("boot and lazy recovery leave a blocked owner untouched without excluding another owner", async () => {
	const blocked = { sub: "blocked" }, healthy = { sub: "healthy" };
	const orphan = () => jobStore.createJob({ chatId: chatStore.createChat("Orphan").id, kind: "research", toolCallId: "work" });
	const bad = runAs(blocked, () => { const job = orphan(); blockWorkspace(); return job; });
	const good = runAs(healthy, orphan);
	const spawns: string[] = [];
	setJobRespawn(id => spawns.push(`${scopedUserTag()}:${id}`));
	runAs(blocked, recoverStaleJobs);
	recoverAllUsers();
	await drain();
	assert.deepEqual(spawns, [`healthy:${good.id}`]);
	assert.deepEqual(runAs(blocked, () => jobStore.getJob(bad.id)), bad);
	runAs(healthy, () => jobStore.updateJob(good.id, { status: "done" }));
});

test("same chat and job IDs: a cut delays only its own pump; both wakes have fresh leases until persistence", async t => {
	const advance = clock(t);
	const a = { sub: "one" }, b = { sub: "two" };
	const chat = runAs(a, () => chatStore.createChat("Shared ID"));
	const { job, steer } = runAs(a, () => pending(chat.id));
	runAs(b, () => {
		install(chat);
		const root = userPaths().jobs;
		fs.mkdirSync(root, { recursive: true });
		fs.writeFileSync(path.join(root, `${job.id}.json`), JSON.stringify(job));
	});
	const finish = Promise.withResolvers<void>();
	const started: string[] = [];
	setTurnRunner(async (id, input) => {
		started.push(scopedUserTag()!);
		await finish.promise;
		assertWorkspaceWrite();
		assert.equal(input.type, "steers");
		chatStore.saveMessages(id, [...input.steers]);
		return 200;
	});
	const deliveries: Promise<void>[] = [];
	for (const user of [a, b]) {
		await runAs(user, () => withWorkspaceUse(() => {
			const delivery = deliverJobResult(steer);
			assert.equal(deliverJobResult(steer), delivery);
			deliveries.push(delivery);
		}));
	}
	assert.notEqual(deliveries[0], deliveries[1]);
	await runAs(a, () => withArchiveCut(async () => {
		assert(archiveDeliveryBusy(chat.id));
		await advance();
		assert.deepEqual(started, ["two"]);
	}));
	await drain();
	assert.deepEqual(started, ["two", "one"]);
	for (const user of [a, b]) await runAs(user, async () => {
		assert(archiveDeliveryBusy(chat.id));
		await assert.rejects(withArchiveCut(async () => undefined), { code: "workspace_busy" });
	});
	finish.resolve();
	await drain();
	for (const user of [a, b]) await runAs(user, async () => {
		assert.equal(jobStore.getJob(job.id)?.delivery?.status, "delivered");
		assert.deepEqual(chatStore.getChat(chat.id)?.messages.map(m => m.id), [steer.id]);
		await withArchiveCut(async () => assert.equal(archiveDeliveryBusy(chat.id), false));
	});
	await Promise.all(deliveries);
});

test("quiz polling, grace and 409 backoff allow cuts and recheck the gates before retrying", t => runAs({ sub: "retry" }, async () => {
	const advance = clock(t);
	const { id } = chatStore.createChat("Retry");
	const { job, steer } = pending(id);
	const question = batch("quiz").slice(0, 1);
	chatStore.saveMessages(id, question);
	let attempts = 0;
	setTurnRunner(async () => { attempts++; return 409; });
	const delivery = deliverJobResult(steer);
	await withArchiveCut(async () => {
		await advance();
		assert.equal(attempts, 0);
		chatStore.saveMessages(id, []);
	});
	await drain();
	await withArchiveCut(async () => {
		await advance();
		assert.equal(attempts, 0);
	});
	await drain();
	assert.equal(attempts, 1);
	await withArchiveCut(async () => {
		await advance();
		chatStore.saveMessages(id, [steer]);
		assert.equal(jobStore.getJob(job.id)?.delivery?.status, "pending");
	});
	await drain();
	assert.equal(jobStore.getJob(job.id)?.delivery?.status, "delivered");
	await delivery;
	await advance();
	assert.equal(attempts, 1, "the saved marker supersedes a retry");
}));

test("mount, release and sweep wait for publication before restoring a probe or acknowledging results", t => runAs({ sub: "restore" }, async () => {
	const advance = clock(t);
	const chat = chatStore.createChat("Probe");
	const { id } = chat;
	const { job, steer } = pending(id);
	const messages = batch("probe_done");
	install({ ...chat, version: ARCHIVED_CHAT_VERSION, messages: [steer, ...messages],
		archive: { importedMessageIds: messages.map(m => m.id), importedJobIds: [job.id] } });
	let wakes = 0;
	setTurnRunner(async () => { wakes++; return 200; });
	await withArchiveCut(async () => {
		listJobs(id);
		resumeImportedDeliveries(id);
		recoverStaleJobs();
		await advance();
		assert.equal(jobStore.getJob(job.id)?.delivery?.status, "pending");
		chatStore.saveMessages(id, [steer, ...messages, buildProbeHandoffSteer(id)]);
	});
	await drain();
	await advance();
	assert.equal(wakes, 0);
	assert.equal(jobStore.getJob(job.id)?.delivery?.status, "delivered");
	assert.equal(archiveDeliveryBusy(id), false);
}));

test("detached plugin recovery excludes cuts through its final failure notice", t => runAs({ sub: "plugin" }, async () => {
	const advance = clock(t);
	const { id } = chatStore.createChat("Recover task");
	const job = jobStore.createJob({ chatId: id, kind: "plugin", toolCallId: "plugin" });
	const finish = Promise.withResolvers<void>();
	setPluginJobRecovery(async () => { await finish.promise; throw new Error("No saved task"); });
	recoverStaleJobs();
	await drain();
	await assert.rejects(withArchiveCut(async () => undefined), { code: "workspace_busy" });
	finish.resolve();
	await drain();
	await withArchiveCut(async () => {
		assert.deepEqual(jobStore.getJob(job.id)?.delivery, { kind: "failure", status: "pending" });
		assert(archiveDeliveryBusy(id));
	});
	discardChatDeliveries(id);
	await advance();
}));

test("apply sees parked user input and handed-off cargo even without a live agent or a job row", () => runAs({ sub: "registry" }, () => {
	const { id } = chatStore.createChat("Parked");
	const input = newUserSteer("One more question", "composer-id");
	const handed: LhMessage[] = [];
	const agent = { steer: (m: LhMessage) => handed.push(m) } as unknown as Parameters<typeof registerLiveAgent>[1];
	registerLiveAgent(id, agent);
	assert(steerLiveChat(id, input));
	unregisterLiveAgent(id);
	assert(archiveDeliveryBusy(id));
	assert.equal(runAs({ sub: "other" }, () => archiveDeliveryBusy(id)), false);
	chatStore.saveMessages(id, [input]);
	assert.equal(archiveDeliveryBusy(id), false, "the learner steer is durable even before settlement cleanup");
	discardChatDeliveries(id);
	const { steer } = pending(id);
	registerLiveAgent(id, agent);
	unregisterLiveAgent(id);
	assert.deepEqual(handed.map(m => m.id), [input.id, steer.id]);
	jobStore.deleteJobsForChat(id);
	assert(archiveDeliveryBusy(id));
	discardChatDeliveries(id);
	assert.equal(archiveDeliveryBusy(id), false);
}));

test("apply checks durable obligations without mutating them; only inert imported work is exempt", () => runAs({ sub: "held" }, () => {
	const chat = chatStore.createChat("Hold");
	const { id } = chat;
	for (const messages of [batch("probe_done"), batch("research")]) {
		chatStore.saveMessages(id, messages);
		assert(archiveDeliveryBusy(id));
		install({ ...chat, messages, version: ARCHIVED_CHAT_VERSION, archive: {
			holdId: randomUUID(), importedMessageIds: messages.map(m => m.id), importedJobIds: [],
		} });
		assert.equal(archiveDeliveryBusy(id), false);
		install(chat);
	}
	const { job, steer } = pending(id);
	assert(archiveDeliveryBusy(id));
	chatStore.saveMessages(id, [steer]);
	assert.equal(archiveDeliveryBusy(id), false);
	assert.deepEqual(jobStore.getJob(job.id), job, "a busy check must not acknowledge or normalize");
	const archive = { holdId: randomUUID(), importedMessageIds: [], importedJobIds: [job.id] };
	install({ ...chat, version: ARCHIVED_CHAT_VERSION, archive });
	assert.equal(archiveDeliveryBusy(id), false);
	const local = pending(id);
	assert(archiveDeliveryBusy(id), "a hold cannot disguise a local pending result");
	jobStore.updateJob(local.job.id, { delivery: undefined });
	assert.equal(archiveDeliveryBusy(id), false, "old terminal jobs are inert");
	jobStore.updateJob(local.job.id, { status: "running" });
	assert(archiveDeliveryBusy(id), "a legacy running result still owes a marker");
	assert.equal(jobStore.getJob(local.job.id)?.status, "running");
}));
