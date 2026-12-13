import assert from "node:assert/strict";
import test from "node:test";
import { serializeCitation } from "../src/core/citations.ts";
import type { SessionBundle } from "../src/core/learning-archives.ts";
import { newGraphContextMessage } from "../src/core/native-messages.ts";
import { collectReferences, remapBundle } from "../src/server/learning-archives/remap.ts";
import type { ArchiveGraph } from "../src/store/learning-archives/graph.ts";

const graph: ArchiveGraph = { nodes: [{ id: "n_a", name: "Gravity" }, { id: "n_b", name: "gravity" }].map(n => ({...n, statement: n.name, aliases: [], provenance: [], createdAt: "2026-01-01T00:00:00Z"})), chains: [], sessions: [], coverage: [] };
function maps() {
	return { graph, nodes: new Map([["n_a", "n_dest"]]), sources: new Map([["chat_a", "chat_b"], ["src_x", "src_y"]]),
		jobs: new Map([["job_a", "job_b"]]), messages: new Map<string, string>(), warnings: [] as string[] };
}
function bundle(messages: unknown[], extra = {}, jobs: unknown[] = []) {
	return { chat: { id: "chat_a", messages, ...extra }, jobs } as SessionBundle;
}
function call(name: string, args: unknown) { return { type: "toolCall", name, id: "repeat", arguments: args }; }
function result(toolName: string, details: unknown, text = "ok") {
	return { id: `result_${toolName}_${details === null ? "empty" : "reply"}`, role: "toolResult", toolCallId: "repeat", toolName, details, content: [{ type: "text", text }] };
}
function marker(id: string, customType: string, details: unknown, content = "") {
	return { id, role: "custom", customType, details, content };
}

test("source-order names resolve before slicing; only matched plugin poses and graph fields change", () => {
	const pick = { id: "n_a", name: "Earlier name", statement: "n_a remains prose" };
	const context = { ...newGraphContextMessage([pick], ["n_a"]), id: "context", timestamp: 23 };
	const input = { target: ["Gravity"], payload: { target: ["n_a"] } };
	const pose = { input, problemSchema: { $ref: "not-a-schema" } };
	const source = bundle([context, { role: "assistant", id: "a", content: [
		call("ext", { target: ["n_ignore"] }), call("ext", input), call("problem", { target: '["GRAVITY","n_missing"]' }),
		call("quiz", { nodeId: "n_a" }), call("list_propositions", { session: "src_x" }),
	] }, result("ext", null), result("ext", { pluginProblem: pose })]);
	const before = structuredClone(source);
	assert.deepEqual(collectReferences(source, graph), { nodes: new Set(["n_a", "n_missing"]), sources: new Set(["src_x"]) });
	const selected = remapBundle(source, { ...maps(), nodes: new Map(), sources: new Map() });
	assert.deepEqual(selected.chat.messages[0], context);
	assert.match(JSON.stringify(selected.chat.messages[1]), /n_a/);
	const output = remapBundle(source, maps());
	const mappedPick = { ...pick, id: "n_dest" };
	assert.deepEqual(output.chat.messages[0], { ...context, details: { propositions: [mappedPick], chains: ["n_a"] },
		content: newGraphContextMessage([mappedPick], ["n_a"]).content });
	const mapped = { ...input, target: ["n_dest"] };
	assert.deepEqual(output.chat.messages[1]?.content, [call("ext", { target: ["n_ignore"] }), call("ext", mapped),
		call("problem", { target: '["n_dest","n_missing"]' }), call("quiz", { nodeId: "n_a" }), call("list_propositions", { session: "src_y" })]);
	assert.deepEqual(output.chat.messages[3], result("ext", { pluginProblem: { ...pose, input: mapped } }));
	assert.deepEqual(source, before);
});

test("fork binds acknowledgements, markers, turn associations and compaction without touching worker data", () => {
	const ack = "Dispatched (job job_a). job_a";
	const source = bundle([result("research", ack, ack), result("worker", { dispatched: true, jobId: "job_a", taskId: "job_a" }),
		marker("steer_job_a", "subagent-steer", { jobId: "job_a", result: { jobId: "job_a" } }),
		marker("steer_probe_chat_a", "probe-handoff", { chatId: "chat_a" }),
		marker("compact", "compaction", { firstKeptMessageId: "steer_job_a" }, "job_a chat_a")],
		{ turns: [{ messageId: "steer_probe_chat_a" }] }, [{ id: "job_a", chatId: "chat_a", plugin: { taskId: "job_a" } }]);
	const args = maps();
	const { chat, jobs } = remapBundle(source, args);
	assert.equal(chat.id, "chat_b");
	assert.deepEqual(jobs, [{ id: "job_b", chatId: "chat_b", plugin: { taskId: "job_a" } }]);
	assert.deepEqual(chat.turns, [{ messageId: "steer_probe_chat_b" }]);
	assert.deepEqual(chat.messages, [result("research", "Dispatched (job job_b). job_a", "Dispatched (job job_b). job_a"),
		result("worker", { dispatched: true, jobId: "job_b", taskId: "job_a" }),
		marker("steer_job_b", "subagent-steer", { jobId: "job_b", result: { jobId: "job_a" } }),
		marker("steer_probe_chat_b", "probe-handoff", { chatId: "chat_b" }),
		marker("compact", "compaction", { firstKeptMessageId: "steer_job_b" }, "job_a chat_a")]);
	assert.deepEqual([...args.messages], [["steer_job_a", "steer_job_b"], ["steer_probe_chat_a", "steer_probe_chat_b"]]);
	assert.match(args.warnings.join(), /summary/);
});

function link(chatId: string, messageId: string) {
	return serializeCitation({ version: 1, chatId, messageId, text: "quote", start: 2, end: 7, prefix: "a ", suffix: ".", comment: "chat_a" });
}
test("learner links, generated copies and exact bindings move together; payloads and assistant prose stay intact", () => {
	const old = link("chat_a", "lesson"), next = link("chat_b", "new");
	const entry = { text: old, quoteCitations: [old] };
	const answer = { kind: "plugin-question", answer: { thinking: old }, thinking: old };
	const occurrence = { messageId: "lesson", contentIndex: 0, toolCallId: "repeat", toolName: "ext" };
	const args = maps();
	args.messages.set("lesson", "new");
	const source = bundle([{ id: "lesson", role: "assistant", lhQuestions: { 0: { occurrence } }, content: [call("ext", {}), { type: "text", text: old }] },
		{ ...result("ext", answer, JSON.stringify(answer)), lhQuestionOccurrence: occurrence },
		{ id: "user", role: "user", content: `${old} ${link("chat_missing", "lesson")}` },
		marker("think", "practice-thinking", { text: old }, `Notes ${old}`),
		marker("exchange_side_lesson_update_1", "side-question", { threadId: "side_lesson", updates: [entry] }, `Update\nConversation: side_lesson\n${old}`)],
		{ sideChats: [{ id: "side_lesson", anchor: { messageId: "lesson", partId: "lesson-t2" }, messages: [entry], contextSnapshot: [entry] }] });
	assert.deepEqual(collectReferences(source, graph).sources, new Set(["chat_a", "chat_missing"]));
	const { chat } = remapBundle(source, args);
	const moved = { text: next, quoteCitations: [next] };
	assert.deepEqual(chat.sideChats, [{ id: "side_new", anchor: { messageId: "new", partId: "new-t2" }, messages: [moved], contextSnapshot: [moved] }]);
	const updated = { ...answer, thinking: next };
	const binding = { ...occurrence, messageId: "new" };
	assert.deepEqual(chat.messages, [{ id: "new", role: "assistant", lhQuestions: { 0: { occurrence: binding } }, content: [call("ext", {}), { type: "text", text: old }] },
		{ ...result("ext", updated, JSON.stringify(updated)), lhQuestionOccurrence: binding },
		{ id: "user", role: "user", content: `${next} ${link("chat_missing", "lesson")}` },
		marker("think", "practice-thinking", { text: next }, `Notes ${next}`),
		marker("exchange_side_new_update_1", "side-question", { threadId: "side_new", updates: [moved] }, `Update\nConversation: side_new\n${next}`)]);
});

test("identity exports pin encoded names to the first source definition", () => {
	const source = bundle([{ id: "a", role: "assistant", content: [call("problem", { target: '["gravity"]' })] }]);
	const args = { ...maps(), nodes: new Map(), sources: new Map() };
	const selected = remapBundle(source, args);
	assert.deepEqual(selected.chat.messages[0]?.content, [call("problem", { target: '["n_a"]' })]);
	assert.deepEqual(remapBundle(selected, args), selected);
});

test("native answers and practice submission copies map only learner channels", () => {
	const old = link("chat_a", "lesson"), next = link("chat_b", "lesson");
	const submission = { kind: "plugin-problem-submission", thinking: old, submission: { text: old } };
	const answer = { kind: "quiz", questionText: old, other: old, note: old, readingThinking: old };
	const source = bundle([result("quiz", answer, JSON.stringify({ other: old, thinkingWhileReading: old })),
		marker("send", "plugin-problem-submission", submission, JSON.stringify(submission)),
		marker("history", "side-question-told", { threadId: "legacy", snapshot: [{ quotes: [old] }] }),
		marker("steer_job_a", "subagent-abort", { jobId: "job_a", failure: old }, old)]);
	const moved = { ...submission, thinking: next };
	assert.deepEqual(remapBundle(source, maps()).chat.messages, [
		result("quiz", { ...answer, other: next, note: next, readingThinking: next }, JSON.stringify({ other: next, thinkingWhileReading: next })),
		marker("send", "plugin-problem-submission", moved, JSON.stringify(moved)),
		marker("history", "side-question-told", { threadId: "legacy", snapshot: [{ quotes: [next] }] }),
		marker("steer_job_b", "subagent-abort", { jobId: "job_b", failure: old }, old)]);
});
