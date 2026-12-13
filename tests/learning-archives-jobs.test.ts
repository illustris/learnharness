import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ChatRecord } from "../src/core/contracts/chat.ts";
import type { JobRecord } from "../src/core/contracts/jobs.ts";

const root = mkdtempSync(join(tmpdir(), "lh-archive-jobs-"));
process.env.LH_DATA_DIR = root;
process.env.LH_AUTH_FILE = join(root, "auth.json");
writeFileSync(process.env.LH_AUTH_FILE, "{}");
// Load the archive dependency graph only after isolating module-time configuration.
test.after(() => rmSync(root, { recursive: true, force: true }));
const archive = await import("../src/store/learning-archives/jobs.ts");
const { portableJobs, markerJobIds } = archive;
const validateJob: typeof archive.validateJob = archive.validateJob;
const { registerJobAbort, unregisterJobAbort } = await import("../src/agent/subagents/aborts.ts");
const { buildJobFailureSteer } = await import("../src/core/contracts/jobs.ts");

const golden = join(import.meta.dirname, "fixtures", "golden-data");
const chat: ChatRecord = JSON.parse(readFileSync(join(golden, "chats", "chat_mv27rrra_feff23b6.json"), "utf8"));
const jobs: JobRecord[] = readdirSync(join(golden, "jobs")).filter(f => f.endsWith(".json")).map(file => {
	const job: unknown = JSON.parse(readFileSync(join(golden, "jobs", file), "utf8"));
	validateJob(job, file.slice(0, -5));
	return job;
});
const visual = jobs.find(j => j.kind === "visual")!;
const abort = jobs.find(j => j.error === "Aborted by learner")!;
const invalid = { status: 422, code: "invalid_archive" };
function withoutMarker(job: JobRecord): ChatRecord {
	return { ...chat, messages: chat.messages.filter(m => m.id !== `steer_${job.id}`) };
}

test("golden history keeps inert orphan jobs and reserves every marker even without a job file", () => {
	const warnings: string[] = [];
	const owned = jobs.filter(j => j.chatId === chat.id);
	const orphan = jobs.filter(j => j.chatId !== chat.id);
	assert.equal(orphan.length, 2);
	assert.deepEqual(portableJobs(undefined, orphan, warnings), orphan);
	assert.deepEqual(portableJobs(chat, owned, warnings), owned);
	const missing = markerJobIds(chat).filter(id => !owned.some(j => j.id === id));
	assert.deepEqual(missing.sort(), ["job_mv27rx2o_c2597e52", "job_mv28454d_22495eef", "job_mv28454n_25dc3185"]);
	assert.equal(warnings.length, missing.length);
	for (const id of missing) assert.ok(warnings.some(w => w.includes(id)));
});

test("only complete nonlive local work projects to terminal delivery, leaving the source untouched", () => {
	for (const job of [visual, jobs.find(j => j.kind === "pdf")!]) {
		const legacy: JobRecord = { ...job, status: "running" };
		assert.throws(() => validateJob(legacy, job.id), invalid);
		assert.throws(() => validateJob({ ...legacy, result: undefined }, job.id, true), { status: 409 });
		registerJobAbort(job.id, new AbortController());
		try { assert.throws(() => validateJob(legacy, job.id, true), { status: 409 }); }
		finally { unregisterJobAbort(job.id); }
		const [pending] = portableJobs(withoutMarker(job), [legacy], []);
		assert.equal(pending!.status, job.status);
		assert.deepEqual(pending!.delivery, { kind: "result", status: "pending" });
		assert.equal(portableJobs(chat, [legacy], [])[0]!.delivery?.status, "delivered");
		assert.equal(legacy.status, "running");
		assert.equal(legacy.delivery, undefined);
	}
});

test("abort and recovery failure are distinct notices and require the right marker", () => {
	const pending: JobRecord = { ...abort, delivery: { kind: "abort", status: "pending" } };
	const [delivered] = portableJobs(chat, [pending], []);
	assert.deepEqual(delivered!.delivery, { kind: "abort", status: "delivered" });
	assert.equal(pending.delivery!.status, "pending");
	assert.throws(() => portableJobs(withoutMarker(abort), [delivered!], []), invalid);
	assert.throws(() => portableJobs(undefined, [pending], []), invalid);
	const failure: JobRecord = { ...abort, error: "Unavailable", delivery: { kind: "failure", status: "pending" } };
	validateJob(failure, failure.id);
	assert.throws(() => portableJobs(chat, [failure], []), invalid);
	const history = withoutMarker(abort);
	history.messages.push(buildJobFailureSteer(failure, "Unavailable"));
	assert.equal(portableJobs(history, [failure], [])[0]!.delivery?.status, "delivered");
});

test("marker identity, payload and original dispatch are checked even for missing job files", () => {
	for (const patch of [{ jobId: "unrelated" }, { kind: "research" }, { toolCallId: abort.toolCallId }, { result: { svg: 42 } }]) {
		const history = structuredClone(chat);
		const m = history.messages.find(m => m.id === `steer_${visual.id}`)!;
		assert.ok(m.role === "custom");
		Object.assign(m.details as object, patch);
		assert.throws(() => portableJobs(history, [], []), invalid);
	}
	assert.throws(() => portableJobs(chat, [{ ...visual, result: { svg: "different" } }], []), invalid);
	assert.throws(() => portableJobs(chat, [{ ...visual, chatId: "other" }], []), invalid);
	assert.throws(() => portableJobs(chat, [visual, visual], []), invalid);
});

test("invalid identity, accounting and inconsistent completed payloads fail before import", () => {
	for (const patch of [{ id: "other" }, { chatId: "../bad" }, { runtime: true }, { usage: { model: "m", steps: -1 } },
		{ status: "error" }, { result: { svg: "" } }, { delivery: { kind: "abort", status: "pending" } },
		{ result: undefined }, { result: { svg: "x", image: { path: "/x", snapshotId: "../x" } } }]) {
		assert.throws(() => validateJob({ ...visual, ...patch }, visual.id), invalid);
	}
});
