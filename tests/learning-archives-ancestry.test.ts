import assert from "node:assert/strict";
import test from "node:test";
import { compareSession, type SessionBundle } from "../src/core/learning-archives.ts";
import { chooseBranch, matchingBase, sessionHash, sessionReceipt } from "../src/server/learning-archives/ancestry.ts";

const date = "2026-01-01T00:00:00Z";
function session(history: string, title = "Lesson"): SessionBundle {
	return {
		chat: {
			id: "chat_dest", createdAt: date, updatedAt: date, title,
			messages: [...history].map((content, timestamp) => ({ role: "user", id: `m${timestamp}`, content, timestamp })),
		},
		jobs: [],
	};
}

function branch(id: string, source: SessionBundle) {
	return { id, receipt: sessionReceipt(source, source) };
}

test("a continuation selects the longest compatible branch, never a sibling or an arbitrary tie", () => {
	const original = branch("original", session("ABD"));
	const fork = branch("fork", session("ABC"));
	const branches = [branch("ancestor", session("AB")), original, fork];
	assert.deepEqual(chooseBranch(session("ABCE"), branches), ["fork"]);
	assert.deepEqual(chooseBranch(session("XBC"), branches), []);
	assert.deepEqual(chooseBranch(session("ABCE"), [...branches, fork, branch("other", session("ABC", "Edited"))]), ["fork", "other"]);
});

test("exact accepted source wins over same-history branches even after destination edits", () => {
	const source = session("AB", "Incoming");
	const local = session("AB", "Local");
	const receipt = sessionReceipt(source, local);
	assert.notDeepEqual(receipt.source, receipt.destination);
	const branches = [branch("other", local), { id: "accepted", receipt }];
	assert.deepEqual(chooseBranch(source, branches), ["accepted"]);
	assert.deepEqual(chooseBranch(local, branches), ["other"]);
	assert.deepEqual(chooseBranch(source, [...branches, branch("copy", source)]), ["accepted", "copy"]);
});

test("snapshots normalize stamps, flags, collections and activity but retain job payload and native message order", () => {
	const source = session("AB");
	source.jobs.push({ id: "job_a", chatId: source.chat.id, kind: "demo", toolCallId: "call", status: "done",
		activity: "Done", createdAt: date, updatedAt: date, result: { html: "first" } });
	const copy = structuredClone(source);
	Object.assign(copy.chat, { version: 3, archive: { holdId: "hold", importedMessageIds: [], importedJobIds: [] },
		kind: "teach", updatedAt: "2026-01-02T00:00:00Z", turns: [], extractions: [], sideChats: [], imageSnapshots: {} });
	copy.jobs[0]!.updatedAt = copy.chat.updatedAt;
	const receipt = sessionReceipt(source, source);
	assert.equal(sessionReceipt(copy, copy).snapshot, receipt.snapshot);
	copy.jobs[0]!.result = { html: "second" };
	assert.notEqual(sessionReceipt(copy, copy).snapshot, receipt.snapshot);
	source.chat.messages.reverse();
	assert.notEqual(sessionReceipt(source, source).snapshot, receipt.snapshot);
});

test("both histories must retain the accepted base; matching ancestry does not authorize merging conflicting tails", () => {
	const base = session("AB");
	const receipt = sessionReceipt(base, base);
	const local = session("ABC"), incoming = session("ABD");
	assert.equal(matchingBase(local, incoming, receipt), true);
	assert.equal(compareSession(local, incoming, receipt, sessionHash).status, "diverged");
	for (const changed of [session("A"), session("AXC")]) {
		assert.equal(matchingBase(changed, incoming, receipt), false);
		assert.equal(matchingBase(local, changed, receipt), false);
	}
	local.chat.kind = "practice";
	assert.equal(matchingBase(local, incoming, receipt), false);
});

test("a clean extension advances but concurrent title changes conflict", () => {
	const base = session("AB");
	const receipt = sessionReceipt(base, base);
	const incoming = session("ABC", "New title");
	assert.equal(compareSession(base, incoming, receipt, sessionHash).status, "fast-forward");
	assert.equal(compareSession(session("AB", "Local edit"), incoming, receipt, sessionHash).status, "diverged");
});
