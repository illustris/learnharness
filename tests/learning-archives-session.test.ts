import assert from "node:assert/strict";
import test from "node:test";
import type { SideChatThread, TurnUsage } from "../src/core/contracts/chat.ts";
import type { JobRecord } from "../src/core/contracts/jobs.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import {
	archiveCanonical, compareSession, comparableHistory, normalizedSession, sessionComponents,
	type SessionBundle, type SessionReceipt,
} from "../src/core/learning-archives.ts";
import { sessionHash, sessionReceipt } from "../src/server/learning-archives/ancestry.ts";

const at = "2026-01-01T00:00:00Z";
const later = "2026-01-02T00:00:00Z";
function session(history: string): SessionBundle {
	return {
		chat: {
			id: "chat_1", title: "Test lesson", createdAt: at, updatedAt: at,
			messages: [...history].map((content, timestamp) => ({ id: `m${timestamp}`, role: "user", content, timestamp })),
		},
		jobs: [],
	};
}

function receipt(source: SessionBundle, destination = source): SessionReceipt {
	const components = (bundle: SessionBundle) => Object.fromEntries(Object.entries(sessionComponents(bundle))
		.map(([key, value]) => [key, archiveCanonical(value)]));
	return {
		source: components(source), destination: components(destination),
		prefix: comparableHistory(source).map(archiveCanonical), snapshot: archiveCanonical(normalizedSession(source)),
	};
}

test("new, exact replay, clean advance and older snapshot do not use import time or record stamps", () => {
	const local = session("AB"), incoming = session("ABC");
	Object.assign(local.chat, { version: 3, archive: { holdId: "local" }, kind: "teach", turns: [], settings: {}, updatedAt: later });
	assert.equal(compareSession(undefined, incoming).status, "new");
	assert.equal(compareSession(local, session("AB")).status, "identical");
	const result = compareSession(local, incoming);
	assert.equal(result.status, "fast-forward");
	assert.ok(!result.optIn);
	assert.deepEqual(result.merged!.chat.messages, incoming.chat.messages);
	assert.equal(result.merged!.chat.updatedAt, later);
	assert.equal(compareSession(result.merged, incoming).status, "identical");
	assert.equal(compareSession(result.merged, session("A")).status, "destination-ahead");
	assert.deepEqual(local.chat.messages, session("AB").chat.messages);
	assert.deepEqual(incoming, session("ABC"));
});

test("identity, signed history, inserted compaction and edits under the same ID cannot fast-forward", () => {
	const local = session("AB");
	for (const patch of [{ id: "chat_2" }, { createdAt: later }, { kind: "practice" }]) {
		const incoming = session("ABC");
		Object.assign(incoming.chat, patch);
		assert.equal(compareSession(local, incoming).status, "diverged");
	}
	for (const patch of [{ id: "different" }, { timestamp: 5 }, { content: "edited" }]) {
		const incoming = session("ABC");
		Object.assign(incoming.chat.messages[1]!, patch);
		assert.equal(compareSession(local, incoming).status, "diverged");
	}
	const inserted = session("ABC");
	inserted.chat.messages.splice(1, 0, { id: "compact", role: "custom", customType: "compaction", content: "summary", display: true, timestamp: 2, details: { firstKeptMessageId: "m1" } });
	assert.equal(compareSession(local, inserted).status, "diverged");
	const result: LhMessage = { id: "r", role: "toolResult", toolName: "ask", toolCallId: "c", isError: false, timestamp: 2,
		content: [{ type: "text", text: "answer", textSignature: "original" }], details: { nested: { a: true, b: [1, 2] } } };
	local.chat.messages.push(result);
	const reordered = session("AB");
	reordered.chat.messages.push({ ...result, details: { nested: { b: [1, 2], a: true } } });
	assert.equal(compareSession(local, reordered).status, "identical");
	for (const change of [{ details: { nested: { b: [2, 1], a: true } } }, { content: [{ type: "text", text: "answer", textSignature: "changed" }] }]) {
		const edited = structuredClone(reordered);
		Object.assign(edited.chat.messages[2]!, change);
		assert.equal(compareSession(local, edited).status, "diverged");
	}
});

function side(id: string, answer?: string): SideChatThread {
	const thread: SideChatThread = {
		id, open: true, createdAt: at,
		anchor: { messageId: "m0", partId: "m0-t0", blockIndex: 0, blockText: "Quote" },
		messages: [{ id: `${id}_q`, role: "user", text: "Why?", at }],
	};
	if (answer) thread.messages.push({ id: `${id}_a`, role: "assistant", text: answer, at });
	return thread;
}

test("side prefixes extend independently in destination order, without deleting destination-only exchanges", () => {
	const local = session("A"), incoming = session("A");
	local.chat.sideChats = [side("one", "Local"), side("two"), side("three")];
	incoming.chat.sideChats = [side("four"), side("two", "Incoming"), side("one")];
	const result = compareSession(local, incoming);
	assert.equal(result.status, "fast-forward");
	assert.deepEqual(result.merged!.chat.sideChats, [side("one", "Local"), side("two", "Incoming"), side("three"), side("four")]);
	assert.equal(compareSession(result.merged, incoming).status, "destination-ahead");
	for (const change of [side("one", "Different"), { ...side("one"), createdAt: later },
		{ ...side("one"), anchor: { ...side("one").anchor, blockIndex: 1 } },
		{ ...side("one"), contextSnapshot: side("one").messages }, { ...side("one"), open: false }]) {
		incoming.chat.sideChats = [change];
		assert.equal(compareSession(local, incoming).status, "diverged");
	}
	incoming.chat.sideChats = [{ ...side("other"), messages: side("two").messages }];
	assert.equal(compareSession(local, incoming).status, "diverged");
});

test("older main history cannot apply independent side additions, newer timestamps or title changes", () => {
	const old = session("A"), local = session("AB");
	const base = receipt(old);
	old.chat.updatedAt = later;
	assert.equal(compareSession(local, old, base).status, "destination-ahead");
	old.chat.sideChats = [side("new")];
	assert.equal(compareSession(local, old, base).status, "diverged");
	delete old.chat.sideChats;
	old.chat.title = "Older name";
	assert.equal(compareSession(local, old, base).status, "diverged");
});

test("keyed usage and image pools merge independently; unequal same-key values conflict", () => {
	const local = session("A"), incoming = session("A");
	const turn: TurnUsage = { id: "a", messageId: "m0", at, model: "example:model", steps: [] };
	const stage = { model: turn.model, steps: [] };
	const extraction = { startedAt: 1, at, durationMs: 3, stages: { extractor: stage, auditor: stage } };
	const image = { mimeType: "image/png" as const, width: 1, height: 1, data: "image" };
	local.chat.turns = [turn];
	local.chat.extractions = [extraction];
	local.chat.imageSnapshots = { original: image };
	incoming.chat.turns = [{ ...turn, id: "b" }];
	incoming.chat.extractions = [{ ...extraction, startedAt: 2 }];
	incoming.chat.imageSnapshots = { other: image };
	incoming.chat.updatedAt = later;
	const result = compareSession(local, incoming);
	assert.equal(result.status, "fast-forward");
	assert.deepEqual(result.merged!.chat.turns, [turn, ...incoming.chat.turns]);
	assert.deepEqual(result.merged!.chat.extractions, [extraction, ...incoming.chat.extractions]);
	assert.deepEqual(result.merged!.chat.imageSnapshots, { original: image, other: image });
	assert.equal(result.merged!.chat.updatedAt, later);
	for (const change of [{ turns: [{ ...turn, model: "other" }] }, { extractions: [{ ...extraction, durationMs: 4 }] },
		{ imageSnapshots: { original: { ...image, data: "different" } } }]) {
		const changed = session("AB");
		Object.assign(changed.chat, change);
		assert.equal(compareSession(local, changed).status, "diverged");
	}
});

test("SHA receipts distinguish absent pins, preserve local-only changes, and require review for metadata alone", () => {
	const source = session("A"), local = session("A");
	source.chat.settings = { model: { provider: "example", id: "filtered" } };
	const base = sessionReceipt(source, local);
	assert.equal(compareSession(local, source, base, sessionHash).status, "identical");
	local.chat.title = "Local title";
	assert.equal(compareSession(local, source, base, sessionHash).status, "destination-ahead");
	const next = structuredClone(source);
	next.chat.settings!.thinkingLevel = "low";
	const review = compareSession(local, next, base, sessionHash);
	assert.equal(review.status, "fast-forward");
	assert.equal(review.optIn, true);
	assert.match(review.reasons.join(" "), /thinking level/i);
	assert.deepEqual(review.merged!.chat.settings, { thinkingLevel: "low" });
	assert.equal(review.merged!.chat.title, "Local title");
	next.chat.title = "Incoming title";
	assert.equal(compareSession(local, next, base, sessionHash).status, "diverged");
	assert.equal(compareSession(local, next).status, "diverged");
	assert.equal(compareSession(session("Z"), session("ZA"), base, sessionHash).status, "diverged");
});

test("settings, title, tree and side switches resolve independently, including removals and concurrent edits", () => {
	const local = session("A"), next = session("AB");
	local.chat.sideChats = [side("one"), side("two")];
	local.chat.settings = { thinkingLevel: "low" };
	local.chat.tree = { nodes: [{ id: "t", title: "T" }], edges: [], version: 1 };
	const base = receipt(local);
	local.chat.sideChats[0]!.open = false;
	local.chat.settings.model = { provider: "example", id: "choice" };
	next.chat.sideChats = [side("one"), { ...side("two"), open: false }];
	next.chat.title = "Updated title";
	const result = compareSession(local, next, base);
	assert.equal(result.status, "fast-forward");
	assert.ok(!result.optIn);
	assert.equal(result.merged!.chat.title, next.chat.title);
	assert.deepEqual(result.merged!.chat.settings, { model: local.chat.settings.model });
	assert.equal(result.merged!.chat.tree, undefined);
	assert.deepEqual(result.merged!.chat.sideChats!.map(thread => thread.open), [false, false]);
	local.chat.settings.thinkingLevel = "high";
	assert.equal(compareSession(local, next, base).status, "diverged");
});

const job: JobRecord = { id: "job_1", chatId: "chat_1", kind: "demo", toolCallId: "call", status: "done", activity: "finished",
	createdAt: at, updatedAt: at, result: { html: "example" }, delivery: { kind: "result", status: "pending" } };
const marker = { id: "steer_job_1", role: "custom", customType: "subagent-steer", display: true, content: "result", timestamp: 1,
	details: { jobId: job.id, kind: job.kind, toolCallId: job.toolCallId, result: job.result } } as const;

test("only the inversion setting leaves immutable native history on demo/visual steers", () => {
	const local = session("A"), next = session("A");
	local.chat.messages.push(marker);
	next.chat.messages.push({ ...marker, details: { ...marker.details, ui: { inverted: true } } });
	const base = receipt(local);
	assert.equal(compareSession(local, next).status, "diverged");
	const result = compareSession(local, next, base);
	assert.equal(result.optIn, true);
	assert.deepEqual(result.merged!.chat.messages, next.chat.messages);
	assert.equal(compareSession(result.merged, local, base).status, "destination-ahead");
	local.chat.messages[1] = { ...marker, details: { ...marker.details, ui: { inverted: false } } };
	assert.equal(compareSession(local, next, base).status, "diverged");
	for (const details of [{ ...marker.details, result: { html: "changed" } }, { ...marker.details, ui: { unrelated: true } }]) {
		next.chat.messages[1] = { ...marker, details };
		assert.equal(compareSession(local, next, base).status, "diverged");
	}
});

test("job state advances only with matching delivery evidence and never regresses", () => {
	for (const kind of ["result", "abort", "failure"] as const) {
		const local = session("A"), incoming = session("A");
		const pending: JobRecord = { ...job, delivery: { kind, status: "pending" } };
		if (kind !== "result") {
			delete pending.result;
			pending.status = "error";
			pending.error = kind === "abort" ? "Aborted by learner" : "Worker failed";
		}
		local.jobs = [pending];
		incoming.jobs = [{ ...pending, updatedAt: later, delivery: { kind, status: "delivered" } }];
		assert.equal(compareSession(local, incoming).status, "diverged");
		const details = { jobId: job.id, kind: job.kind, toolCallId: job.toolCallId,
			...(kind === "result" ? { result: job.result } : kind === "abort" ? { aborted: true } : { failure: pending.error }) };
		incoming.chat.messages.push({ ...marker, customType: kind === "result" ? "subagent-steer" : "subagent-abort", details });
		const result = compareSession(local, incoming);
		assert.equal(result.status, "fast-forward");
		assert.deepEqual(result.merged!.jobs, incoming.jobs);
		assert.equal(compareSession(incoming, local).status, "destination-ahead");
		const forged = structuredClone(incoming);
		forged.chat.messages[1] = { ...marker, details: { ...details, toolCallId: "other" } };
		assert.equal(compareSession(local, forged).status, "diverged");
	}
});

test("job union ignores only update time; equal IDs cannot replace payload or activate legacy work", () => {
	const local = session("A"), incoming = session("A");
	local.jobs = [job];
	incoming.jobs = [{ ...job, updatedAt: later }];
	assert.equal(compareSession(local, incoming).status, "identical");
	for (const patch of [{ result: { html: "changed" } }, { input: { task: "new" } }, { delivery: undefined }]) {
		const changed = structuredClone(incoming);
		Object.assign(changed.jobs[0]!, patch);
		assert.equal(compareSession(local, changed).status, "diverged");
	}
	incoming.jobs = [{ ...job, id: "job_2", toolCallId: "other" }];
	assert.deepEqual(compareSession(local, incoming).merged!.jobs, [job, ...incoming.jobs]);
});

test("without a receipt a changed tree needs the last new successful plan_init and its own matching full snapshot", () => {
	const local = session("A");
	const tree = { nodes: [{ id: "a", title: "A", summary: "Overview" }, { id: "b", title: "B", summary: "Next" }], edges: [{ from: "a", to: "b" }], version: 2 };
	const result: LhMessage = { id: "r", role: "toolResult", timestamp: 2, toolCallId: "p", toolName: "plan_init", content: [], isError: false, details: { ok: true, tree } };
	const block = { kind: "full", at, current: null, nodes: tree.nodes.map(({ id, title }) => ({ id, title, status: "upcoming" })), edges: tree.edges };
	const snapshot: LhMessage = { id: "s", role: "custom", timestamp: 3, customType: "plan-block", content: "", display: true, details: { planCallId: "p", block } };
	const next = session("A");
	next.chat.tree = tree;
	next.chat.messages.push(result, snapshot);
	assert.deepEqual(compareSession(local, next).merged!.chat.tree, tree);
	const invalid: LhMessage[][] = [[], [result], [snapshot], [snapshot, result], [{ ...result, isError: true }, snapshot],
		[{ ...result, details: { ok: false, tree } }, snapshot],
		[{ ...result, details: { ok: true, tree: { ...tree, version: 1 } } }, snapshot],
		[result, { ...snapshot, details: { planCallId: "other", block } }],
		[result, { ...snapshot, details: { planCallId: "p", block: { ...block, edges: [] } } }],
		[result, snapshot, { ...result, id: "r2", toolCallId: "p2", details: { ok: true, tree: { ...tree, version: 3 } } }]];
	for (const messages of invalid) {
		const changed = session("A");
		changed.chat.tree = tree;
		changed.chat.messages.push(...messages);
		assert.equal(compareSession(local, changed).status, "diverged");
	}
	local.chat.messages.push(result, snapshot);
	assert.equal(compareSession(local, next).status, "diverged", "an old result is not proof of a new tree");
});

test("rejoining historical steers with missing job files cannot redeliver them or activate legacy jobs", () => {
	const local = session("A"), incoming = session("A");
	local.jobs.push(job);
	incoming.chat.messages.push(marker);
	const reunited = compareSession(local, incoming);
	assert.equal(reunited.merged!.jobs[0]!.delivery?.status, "delivered");
	assert.equal(local.jobs[0]!.delivery?.status, "pending");
	const legacy = { ...job };
	delete legacy.delivery;
	local.jobs = [legacy];
	assert.deepEqual(compareSession(local, incoming).merged!.jobs, [legacy]);
	legacy.result = { html: "other" };
	assert.equal(compareSession(local, incoming).status, "diverged");
});
