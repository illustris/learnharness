import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ChatRecord } from "../src/core/contracts/chat.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import type { PluginQuestionSnapshot } from "../src/core/plugin-questions.ts";
import type { CompactionDeps } from "../src/server/compaction.ts";
import type { QuestionTypeResolver } from "../src/server/plugin-questions.ts";
import type { ProblemTypeResolver } from "../src/server/plugin-problems.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-archive-plugin-"));
const directory = path.join(root, "data");
process.env.LH_DATA_DIR = directory;
process.env.LH_AUTH_FILE = path.join(root, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");
const globals = globalThis as typeof globalThis & { __lhPlugins?: unknown };
const previous = globals.__lhPlugins;
const previousFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("Unexpected network in archive tests"); };
after(() => {
	globals.__lhPlugins = previous;
	globalThis.fetch = previousFetch;
	fs.rmSync(root, { recursive: true, force: true });
});

const effects: string[] = [];
const activation = { signal: new AbortController().signal, requireActive() { effects.push("authority"); } };
const definition = { id: "code", label: "Code", contractVersion: 1 };
const resolveQuestionType: QuestionTypeResolver = () => {
	effects.push("question");
	return { status: "available", ...activation, definition: { ...definition, showThinking: false,
		questionSchema: {}, answerSchema: {}, gradeAnswer() { effects.push("grade"); return true; } } };
};
const resolveProblemType: ProblemTypeResolver = () => {
	effects.push("problem");
	return { status: "available", ...activation, definition: { ...definition, tool: { toolName: "pose_code", description: "Pose" },
		problemSchema: {}, submissionSchema: {}, processSubmission() { effects.push("process"); return true; } } };
};
globals.__lhPlugins = {
	get ready() { effects.push("startup"); return Promise.resolve(); },
	host: { resolveQuestionType, resolveProblemType },
};
beforeEach(() => { effects.length = 0; });

// Static route imports would initialize config before the isolated data and auth paths above.
const { GET } = await import("../app/api/chats/[id]/route.ts");
const { POST: dismiss } = await import("../app/api/chats/[id]/dismiss/route.ts");
const { stores } = await import("../src/server/stores.ts");
const { chatStore } = stores;
const { historyPolicy } = await import("../src/server/learning-archives/history.ts");
const { createPluginLearningData } = await import("../src/server/plugin-learning.ts");
const { handleChatInput } = await import("../src/server/chat-handler.ts");
const { createSideChatService } = await import("../src/server/side-chat.ts");
const { ensureCompacted, kickCompaction, compactionInFlight } = await import("../src/server/compaction.ts");
const { pluginQuestionAvailabilityOf, pluginQuestionCompatibilityAppends, preparePluginQuestionSubmission, reconcilePluginQuestionCompatibility } = await import("../src/server/plugin-questions.ts");
const { pluginProblemAvailabilityOf, preparePluginProblemSubmission } = await import("../src/server/plugin-problems.ts");
const { pendingPluginQuestionOf, activeProblemOf, newUserMessage } = await import("../src/core/native-messages.ts");

function install(messages: LhMessage[], options: { practice?: boolean; localPrefix?: number; held?: boolean } = {}) {
	const chat = chatStore.createChat("Imported lesson", options.practice ? "practice" : undefined);
	const previous = options.localPrefix ? { chat: { ...chat, messages: messages.slice(0, options.localPrefix) }, jobs: [] } : undefined;
	const { bundle } = historyPolicy.install({ chat: { ...chat, messages }, jobs: [] }, previous);
	if (options.held) bundle.chat.archive!.holdId = crypto.randomUUID();
	fs.writeFileSync(path.join(directory, "chats", `${chat.id}.json`), JSON.stringify(bundle.chat));
	return chatStore.getChat(chat.id)!;
}
async function detail({ id }: ChatRecord) {
	const response = await GET(new Request(`http://fixture/api/chats/${id}`), { params: Promise.resolve({ id }) });
	assert.equal(response.status, 200);
	return response.json();
}
function skip({ id }: ChatRecord, input: unknown) {
	return dismiss(new Request(`http://fixture/api/chats/${id}/dismiss`, { method: "POST", body: JSON.stringify({ input }) }), { params: Promise.resolve({ id }) });
}
function question(messageId: string) {
	const occurrence = { messageId, contentIndex: 0, toolCallId: "reused", toolName: "ask_code" };
	const snapshot: PluginQuestionSnapshot = {
		protocolVersion: 2, pluginId: "fixture", typeId: "code", label: "Code", variant: "probe", questionId: `q-${messageId}`,
		occurrence, contractVersion: 1, input: { question: "Write code", payload: {} }, questionSchema: { type: "object" },
		answerSchema: { type: "string", description: "PRIVATE-SCHEMA" }, showThinking: false, requiresAnswerRefinement: false, requiresGrading: true,
	};
	const message: LhMessage = { ...fauxAssistantMessage([fauxToolCall(occurrence.toolName, {}, { id: occurrence.toolCallId })], { stopReason: "toolUse" }),
		id: messageId, lhQuestions: { "0": snapshot } };
	const target = { questionId: snapshot.questionId, occurrence };
	return { message, answer: { type: "plugin-question-answer" as const, ...target, answer: "value" }, dismissal: { type: "dismiss-plugin-question", ...target } };
}
function problem(messageId: string) {
	const occurrence = { messageId, contentIndex: 0, toolCallId: "reused", toolName: "pose_code" };
	const input = { statement: "Write code", mode: "composition", modelSolution: "solution", payload: {} };
	const snapshot = { protocolVersion: 1, pluginId: "fixture", typeId: "code", label: "Code", problemId: `p-${messageId}`,
		contractVersion: 1, input, problemSchema: { type: "object" }, submissionSchema: { type: "string" }, requiresSubmissionRefinement: false, requiresProcessing: true };
	const messages: LhMessage[] = [
		{ ...fauxAssistantMessage([fauxToolCall(occurrence.toolName, input, { id: occurrence.toolCallId })], { stopReason: "toolUse" }), id: messageId },
		{ id: `ack-${messageId}`, role: "toolResult", toolCallId: occurrence.toolCallId, toolName: occurrence.toolName, timestamp: 2,
			content: [{ type: "text", text: "Problem posed" }], isError: false, details: { pluginProblem: snapshot } },
	];
	return { messages, submission: { type: "plugin-problem-submission" as const, problemId: snapshot.problemId, occurrence, submission: "code" },
		dismissal: { type: "dismiss-problem", problemCallId: occurrence.toolCallId } };
}

test("imported question is display-only, cannot reconcile or grade, and can be explicitly dismissed", async () => {
	const q = question("imported");
	const chat = install([q.message]);
	const dto = await detail(chat);
	assert.deepEqual(dto.importedMessageIds, ["imported"]);
	assert.deepEqual(dto.pluginQuestionAvailability, { questionId: q.answer.questionId, status: "unavailable" });
	assert.equal("archive" in dto, false);
	assert.doesNotMatch(JSON.stringify(dto), /PRIVATE-SCHEMA/);
	const learning = createPluginLearningData({ directory, chatStore, graphStore: stores.graphStore, isBusy: () => false, isCompacting: () => false, readMetadata: () => null });
	const session = learning.getSession(chat.id)!;
	assert.equal("archive" in session, false);
	assert.deepEqual(session.messages, chat.messages);
	assert.doesNotMatch(JSON.stringify(session), /PRIVATE-SCHEMA/);
	assert.equal(pluginQuestionAvailabilityOf(chat, resolveQuestionType)?.status, "unavailable");
	assert.deepEqual(pluginQuestionCompatibilityAppends(chat, () => ({ status: "incompatible" })), []);
	assert.throws(() => preparePluginQuestionSubmission(chat, q.answer, resolveQuestionType), /unavailable/);
	assert.equal((await handleChatInput(chat.id, q.answer)).status, 400);
	assert.deepEqual(chatStore.getChat(chat.id), chat);
	assert.equal((await skip(chat, q.dismissal)).status, 200);
	const dismissed = chatStore.getChat(chat.id)!;
	assert.equal(pendingPluginQuestionOf(dismissed.messages), undefined);
	assert.deepEqual(dismissed.archive, chat.archive);
	assert.equal(effects.length, 0);

	const local = question("local");
	chatStore.saveMessages(chat.id, [...dismissed.messages, local.message]);
	assert.deepEqual((await detail(chat)).pluginQuestionAvailability, { questionId: local.answer.questionId, status: "available" });
	const record = chatStore.getChat(chat.id)!;
	const prepared = preparePluginQuestionSubmission(record, local.answer, resolveQuestionType);
	const outcome = await prepared.grade!(new AbortController().signal);
	assert.equal(prepared.finish(record, outcome)[0]!.role, "toolResult");
	assert.ok(effects.includes("grade"));
});

test("unreadable imported binding cannot silently cancel, including after host startup", async () => {
	const q = question("unknown");
	const unreadable = structuredClone(q.message);
	Object.assign(unreadable.lhQuestions!["0"]!, { protocolVersion: 99 });
	const chat = install([unreadable]);
	assert.equal(pluginQuestionCompatibilityAppends({ messages: chat.messages }, resolveQuestionType).length, 1);
	await reconcilePluginQuestionCompatibility(chatStore, chat.id);
	assert.deepEqual(effects, []);
	assert.deepEqual(chatStore.getChat(chat.id), chat);
	let reads = 0;
	await reconcilePluginQuestionCompatibility({ ...chatStore, getChat: () => ++reads === 1 ? { ...chat, archive: undefined, messages: [q.message] } : chat }, chat.id);
	assert.deepEqual(chatStore.getChat(chat.id), chat);
	assert.equal((await skip(chat, q.dismissal)).status, 200);
});

for (const localPrefix of [0, 1]) {
	test(`imported practice ${localPrefix ? "ack alone" : "pose"} cannot process, but the next local pose can`, async () => {
		const p = problem("imported");
		const chat = install(p.messages, { practice: true, localPrefix });
		assert.deepEqual((await detail(chat)).pluginProblemAvailability, { problemId: p.submission.problemId, status: "unavailable" });
		assert.equal(pluginProblemAvailabilityOf(chat, resolveProblemType)?.status, "unavailable");
		assert.throws(() => preparePluginProblemSubmission(chat, p.submission, resolveProblemType), /unavailable/);
		assert.equal((await handleChatInput(chat.id, p.submission)).status, 400);
		assert.deepEqual(chatStore.getChat(chat.id), chat);
		assert.equal((await skip(chat, p.dismissal)).status, 200);
		const dismissed = chatStore.getChat(chat.id)!;
		assert.equal(activeProblemOf(dismissed.messages), null);
		assert.equal(effects.length, 0);
		const local = problem("local");
		chatStore.saveMessages(chat.id, [...dismissed.messages, ...local.messages]);
		assert.deepEqual((await detail(chat)).pluginProblemAvailability, { problemId: local.submission.problemId, status: "available" });
		const record = chatStore.getChat(chat.id)!;
		const prepared = preparePluginProblemSubmission(record, local.submission, resolveProblemType);
		const outcome = await prepared.process!(new AbortController().signal);
		assert.equal(prepared.finish(record, outcome)[0]!.role, "custom");
		assert.ok(effects.includes("process"));
	});
}

test("a hold also blocks a trusted local prefix before plugin startup, dismissal, wake or side provider", async () => {
	const q = question("local");
	const chat = install([q.message], { localPrefix: 1, held: true });
	const dto = await detail(chat);
	assert.equal(dto.archiveHold.id, chat.archive!.holdId);
	assert.equal(dto.pluginQuestionAvailability.status, "unavailable");
	assert.equal("archive" in dto, false);
	const side = createSideChatService({ chatStore, instructions: () => "", engineFor: async () => { effects.push("engine"); return new Response(null, { status: 503 }); } });
	for (const response of [await handleChatInput(chat.id, q.answer), await handleChatInput(chat.id, { type: "steers", steers: [] }),
		await handleChatInput(chat.id, { type: "continue" }), await handleChatInput(chat.id, { type: "text", text: "Hello" }),
		await skip(chat, q.dismissal), await side.ask(chat.id, { text: "Explain", quotes: [] })]) {
		assert.equal(response.status, 412);
		assert.equal((await response.json()).code, "archive_held");
	}
	assert.deepEqual(effects, []);
	assert.deepEqual(chatStore.getChat(chat.id), chat);
});

test("held over-threshold history cannot start compaction from preflight or settlement", async () => {
	const chat = install([newUserMessage("x".repeat(200_000)), newUserMessage("y".repeat(200_000)), newUserMessage("recent")], { held: true });
	const deps: CompactionDeps = { chatStore, engine: {} as CompactionDeps["engine"], kind: "teach", modelId: "faux:test", systemPromptTokens: 1, thresholdTokens: 10,
		canStart: () => { effects.push("provider"); return true; },
		summarize: async () => { effects.push("summarize"); throw new Error("Unexpected compaction"); } };
	await ensureCompacted(deps, chat.id);
	kickCompaction(() => deps, chat.id);
	assert.equal(compactionInFlight(chat.id), false);
	assert.deepEqual(effects, []);
	assert.deepEqual(chatStore.getChat(chat.id), chat);
});
