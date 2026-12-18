import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, type ToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import type { UserPaths } from "../config.ts";
import type { ChatRecord, GraphNode, JobRecord } from "../src/core/contracts.ts";
import type { ArchiveSelection, ExportReview, ImportOptions, ImportResult, ImportReview } from "../src/core/learning-archives.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import type { State } from "../src/server/learning-archives/flashcards-data.ts";
import { seedCustomizations } from "./learning-archive-fixture.ts";

// Config caches paths at module load. No store, catalog or route can load before isolation.
const root = mkdtempSync(join(tmpdir(), "lh-archive-roundtrip-"));
Object.assign(process.env, { NODE_ENV: "test" });
process.env.LH_DATA_DIR = root;
process.env.LH_AUTH_FILE = join(root, "auth.json");
writeFileSync(process.env.LH_AUTH_FILE, "{}");
process.env.LH_OIDC_ISSUER = "https://issuer.invalid/archives";
process.env.LH_OIDC_CLIENT_ID = "archive-roundtrip";
process.env.LH_DEFAULT_QUIZZING = "free";
delete process.env.LH_OIDC_STATE_KEY;
delete process.env.LH_DESKTOP_SERVER;
delete process.env.LH_DESKTOP_API_SECRET;
// Allow the normal model/key preflight to succeed, but only the injected faux engine runs.
process.env.ARCHIVE_FIXTURE_KEY = "synthetic-presence-only";
const slot = { endpoint: "classroom", id: "offline" };
const policy = { version: 1, allowUserModels: "shared-only", slots: { strong: slot, cheap: slot, vision: slot },
	endpoints: [{ id: slot.endpoint, label: "Classroom", type: "openai-compatible", baseUrl: "https://operator.invalid",
		apiKeyEnv: "ARCHIVE_FIXTURE_KEY", models: [{ id: slot.id }] }] };
const operator = join(root, "operator-models.json");
writeFileSync(operator, JSON.stringify(policy));
const fetch = globalThis.fetch;
let requests = 0;
globalThis.fetch = async () => { requests++; throw Error("External requests forbidden"); };
after(() => {
	globalThis.fetch = fetch;
	rmSync(root, { recursive: true, force: true });
	assert.equal(requests, 0, "no discovery, extraction, inference or schema requests");
});

const { userPaths, positionsFile, graphFormatFile, renderSettingsFile, sourcesFile, sourceOrganizationFile } = await import("../config.ts");
const { runAs, setRequestUserForTests } = await import("../src/server/request-user.ts");
const { stores: { chatStore, jobStore, graphStore }, effectiveSettings } = await import("../src/server/stores.ts");
const { readArchive } = await import("../src/server/learning-archives/codec.ts");
const { ARCHIVED_CHAT_VERSION, CURRENT_CHAT_VERSION, buildProbeHandoffSteer, buildSubagentSteer } = await import("../src/core/contracts.ts");
const { newUserMessage, newPlanBlockMessage, newGraphContextMessage, activeProblemOf, danglingQuestionOf, toLlmMessages } = await import("../src/core/native-messages.ts");
const { sideConversationEntries } = await import("../src/core/side-chat.ts");
const { phaseAt3Lh } = await import("../src/core/phases.ts");
const { subscribe } = await import("../src/core/event-bus.ts");
const { projectView } = await import("../src/core/view.ts");
const { coverageSlots, coverageOf } = await import("../src/core/coverage.ts");
const { getGraph, deriveView } = await import("../src/core/graph.ts");
const { DEFAULT_RENDER_SETTINGS } = await import("../src/core/render-settings.ts");
const { buildAnswer, normalizeOptions, resolveCorrect } = await import("../src/core/question-core.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { POST: prepare } = await import("../app/api/learning-archives/export/preview/route.ts");
const { POST: download } = await import("../app/api/learning-archives/export/route.ts");
const { POST: start } = await import("../app/api/learning-archives/uploads/route.ts");
const { PUT } = await import("../app/api/learning-archives/uploads/[id]/route.ts");
const { POST: preview } = await import("../app/api/learning-archives/uploads/[id]/preview/route.ts");
const { POST: apply } = await import("../app/api/learning-archives/uploads/[id]/apply/route.ts");
const { GET: detail } = await import("../app/api/chats/[id]/route.ts");
const { GET: image } = await import("../app/api/chats/[id]/images/[snapshotId]/route.ts");

type User = UserPaths & { sub: string };
function user(): User {
	const sub = randomUUID();
	const paths = runAs({ sub }, () => userPaths());
	writeFileSync(paths.authFile, "{}");
	return { sub, ...paths };
}
function save(file: string, value: unknown) {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
}
function load(file: string) { return JSON.parse(readFileSync(file, "utf8")); }
function chatFile(u: User, id: string) { return join(u.chats, `${id}.json`); }
function cardsFile(u: User) { return join(u.data, "core-plugin-data", "flashcards", "flashcards.json"); }
function chat(u: User, id: string) {
	const record = runAs(u, () => chatStore.getChat(id));
	assert.ok(record, id);
	return record;
}
async function hosted<T>(u: User, fn: () => Promise<T>) {
	setRequestUserForTests({ sub: u.sub });
	try { return await fn(); } finally { setRequestUserForTests(undefined); }
}
const base = "http://localhost:3000/api/learning-archives";
function post(path: string, body: unknown) {
	return new Request(`${base}/${path}`, { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:3000" }, body: JSON.stringify(body) });
}
async function json<T>(result: Promise<Response>): Promise<T> {
	const response = await result;
	if (response.status !== 200) assert.fail(`${response.status}: ${await response.text()}`);
	return response.json();
}
async function archive(u: User, selection: ArchiveSelection = { scope: "workspace" }) {
	return hosted(u, async () => {
		const review = await json<ExportReview>(prepare(post("export/preview", selection)));
		const res = await download(post("export", { exportId: review.exportId }));
		if (!res.ok) assert.fail(await res.text());
		return { review, bytes: Buffer.from(await res.arrayBuffer()) };
	});
}
// Decode the actual download to check omitted data, not merely what the importer retained.
async function expand(bytes: Buffer) {
	const dir = mkdtempSync(join(root, "inspect-")), file = join(dir, "transfer.lharchive");
	writeFileSync(file, bytes);
	const { manifest, records } = await readArchive(file, dir, new AbortController().signal);
	const members = new Map<string, unknown>();
	const contents: string[] = [JSON.stringify(manifest)];
	for (const r of records) {
		const data = readFileSync(r.file, "utf8");
		contents.push(data);
		const value = r.kind === "prompt" || r.kind === "flashcard-source" ? data :
			["nodes", "chains", "sessions", "coverage"].includes(r.kind) ? data.split("\n").filter(Boolean).map(line => JSON.parse(line)) : JSON.parse(data);
		members.set(r.id ? `${r.kind}:${r.id}` : r.kind, value);
	}
	return { manifest, members, text: contents.join("\n") };
}
async function upload(u: User, bytes: Buffer) {
	return hosted(u, async () => {
		const { uploadId: id, chunkSize } = await json<{ uploadId: string; chunkSize: number }>(start(post("uploads", { size: bytes.length })));
		const path = `uploads/${id}`;
		const ctx = { params: Promise.resolve({ id }) };
		for (let offset = 0; offset < bytes.length; offset += chunkSize) {
			const part = bytes.subarray(offset, offset + chunkSize);
			const request = new Request(`${base}/${path}?offset=${offset}`, { method: "PUT", body: new Uint8Array(part),
				headers: { "content-type": "application/octet-stream", "content-length": String(part.length) } });
			assert.deepEqual(await json(PUT(request, ctx)), { nextOffset: offset + part.length });
		}
		return {
			review: (options: ImportOptions = {}) => hosted(u, () => json<ImportReview>(preview(post(`${path}/preview`, options), ctx))),
			commit: ({ previewId }: ImportReview) => hosted(u, () => apply(post(`${path}/apply`, { previewId }), ctx)),
		};
	});
}
const at = "2026-01-01T01:02:03.000Z";
const step = { inputTokens: 21, outputTokens: 7, cacheReadTokens: 3, cacheWriteTokens: 4, reasoningTokens: 2 };
const usage = { model: "historical:lesson", steps: [step] };
const extraction = { startedAt: 3, at, durationMs: 5, stages: { extractor: usage, auditor: usage } };
const png = { data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", width: 1, height: 1, mimeType: "image/png" as const };
const snapshotId = createHash("sha256").update(Buffer.from(png.data, "base64")).digest("hex");
const quiz = { question: "What is two plus two?", type: "check", nodeId: "n_sum", options: [{ label: "Four" }, { label: "Five" }], correctAnswer: "Four", explanation: "Count two pairs." };
const pose = { statement: "Combine two pairs", mode: "recall", target: ["n_external"], modelSolution: "Four" };
const prompt = "shared/10-voice.md";
const override = "Use short examples.\r\n";
const drawing = { revision: 4, darkInkColor: "#ffffff", lightInkColor: "#112233", imageScale: 25 };
const rich = { version: 1, revision: 9, chemicalStructures: true, musicalNotation: false, technicalDiagrams: false };
function call(id: string, name: string, args: ToolCall["arguments"]): LhMessage {
	return { ...fauxAssistantMessage([fauxToolCall(name, args, { id })], { stopReason: "toolUse" }), id: `ask_${id}` };
}
function reply(id: string, name: string, details: ToolResultMessage["details"], text = "OK"): LhMessage {
	return { role: "toolResult", id: `reply_${id}`, toolCallId: id, toolName: name, timestamp: 1, isError: false, content: [{ type: "text", text }], details };
}
function lesson(id: string, messages: LhMessage[], kind: "teach" | "practice" = "teach"): ChatRecord {
	return { version: CURRENT_CHAT_VERSION, id, kind, title: `Lesson ${id}`, messages, createdAt: at, updatedAt: at };
}
function fact(id: string, statement: string, chatId: string, messageId = ""): GraphNode {
	return { id, name: `Fact ${id}`, statement, aliases: [], provenance: [{ chatId, messageId }], createdAt: at };
}
function nativeLessons(u: User) {
	const tree = { nodes: [{ id: "pairs", title: "Pairs", summary: "Count pairs" }, { id: "n_sum", title: "Adding", summary: "Count the pairs" }], edges: [{ from: "pairs", to: "n_sum" }], version: 8 };
	const block = { kind: "full", at, current: "n_sum", nodes: [{ id: "pairs", title: "Pairs", status: "visited" }, { id: "n_sum", title: "Adding", status: "current" }], edges: tree.edges };
	const prose = "A pair has two members.";
	const teaching = lesson("chat_teach", [
		{ role: "user", id: "topic", content: [{ type: "text", text: "Teach addition" }, { type: "image", mimeType: png.mimeType, data: png.data }], timestamp: 1 },
		call("assess", "probe_done", { assessment: { strands: [{ strand: "Counting", assessment: "Ready" }] } }), reply("assess", "probe_done", { ok: true }),
		buildProbeHandoffSteer("chat_teach"), call("plan", "plan_init", tree), reply("plan", "plan_init", { tree }), newPlanBlockMessage("plan", block),
		call("image", "show_image", { path: "/not-bundled/example.png" }), reply("image", "show_image", { path: "/not-bundled/example.png", snapshotId, mimeType: png.mimeType, width: 1, height: 1 }),
		{ ...fauxAssistantMessage(prose), id: "prose" },
	]);
	teaching.tree = tree;
	teaching.imageSnapshots = { [snapshotId]: png };
	teaching.sideChats = [{ id: "side_prose", open: true, createdAt: at,
		anchor: { messageId: "prose", partId: "prose-t0", blockIndex: 0, blockText: prose },
		messages: [{ id: "aside", role: "user", text: "An example?", at }, { id: "helper", role: "assistant", text: "Two shoes.", at }] }];
	teaching.messages.push(...sideConversationEntries(teaching), call("check", "quiz", quiz));
	teaching.turns = ["prose", "helper"].map(messageId => ({ ...usage, id: `turn_${messageId}`, messageId, at }));
	teaching.extractions = [extraction];
	const practice = lesson("chat_practice", [newUserMessage("Try one"), call("pose", "problem", pose), reply("pose", "problem", null)], "practice");
	save(chatFile(u, teaching.id), teaching);
	save(chatFile(u, practice.id), practice);
	return { teaching: chat(u, teaching.id), practice: chat(u, practice.id) };
}
function rate(state: State, time: number) {
	const deck = state.decks[0]!, id = deck.propositionIds[0]!;
	const card = state.propositions[id]!, cue = card.cues[0]!;
	const before = card.schedule;
	card.schedule = { ...before, due: time + 60_000, stability: 1, difficulty: 5, state: 1, last_review: time, reps: before.reps + 1 };
	card.firstReviewedAt ??= time;
	card.learningCueId = cue.id;
	card.version++;
	cue.lastReviewedAt = time;
	cue.latestRating = 1;
	state.reviews.push({ id: randomUUID(), ticketId: randomUUID(), requestId: randomUUID(), at: time, propositionId: id, cueId: cue.id,
		before, after: card.schedule, rating: 1, settings: { ...state.settings }, introduced: before.reps === 0, deckIds: before.reps ? [] : [deck.id] });
	state.revision++;
}

async function answerImportedQuiz(u: User, id: string) {
	const options = normalizeOptions(quiz.options);
	const answer = buildAnswer({ id: "check", kind: "quiz", question: quiz.question, mode: "single-select", options,
		correctIndices: resolveCorrect(quiz.correctAnswer, options).indices, explanation: quiz.explanation, createdAt: at }, { values: ["Four"] });
	assert.equal(answer.correct, true);
	const engine = createFauxCore({});
	let seen = "";
	engine.setResponses([context => {
		seen = JSON.stringify(context.messages);
		return fauxAssistantMessage("Correct, two pairs make four.");
	}]);
	await runAs(u, async () => {
		const req = new Request("http://localhost:3000/api/chat", { method: "POST", headers: { "content-type": "application/json" },
			body: JSON.stringify({ chatId: id, input: { type: "answer", toolCallId: "check", answer } }) });
		const response = await handleChatRequest(req, opts => createTeacherAgent(undefined, {
			messages: opts.messages, engine: { model: engine.getModel(), streamFn: engine.streamSimple },
		}));
		if (response.status !== 200) assert.fail(await response.text());
		const turn = runningTurn(id);
		if (turn) await new Response(turn.subscribe()).text();
	});
	assert.match(seen, /Two shoes/);
	assert.match(seen, /Four/);
	const saved = chat(u, id);
	assert.equal(saved.version, ARCHIVED_CHAT_VERSION);
	assert.equal(danglingQuestionOf(saved.messages), null);
	const result = saved.messages.at(-2)!;
	assert.ok(result.role === "toolResult" && result.toolCallId === "check");
	assert.ok(result.details && typeof result.details === "object" && "correct" in result.details);
	assert.equal(result.details.correct, true);
	const reaction = saved.messages.at(-1)!;
	assert.ok(reaction.role === "assistant");
	assert.match(JSON.stringify(reaction.content), /Correct, two pairs make four/);
	assert.ok(!saved.archive!.importedMessageIds.includes(reaction.id));
}

test("full hosted restore preserves native lessons, raw graph and portable data, then resumes the ordinary quiz offline", async () => {
	const src = user(), dst = user(), bystander = user();
	const { teaching, practice } = nativeLessons(src);
	const antigravityResume = { sessionId: "SECRET_NATIVE", fingerprint: "a".repeat(64), messageCount: 1 };
	save(chatFile(src, teaching.id), { ...teaching, antigravityResume,
		sideChats: teaching.sideChats!.map(thread => ({ ...thread, antigravityResume })) });
	const sourceBytes = readFileSync(chatFile(src, teaching.id));
	const { source, markdown } = await seedCustomizations(src.data);
	const state: State = load(cardsFile(src));
	rate(state, 1700000000100);
	save(cardsFile(src), state);
	const settings = load(src.settings);
	settings.agent.prompts[prompt] = true;
	save(src.settings, settings);
	save(join(src.prompts, prompt), override);
	save(join(src.data, "core-plugin-data/drawing-pad/settings.json"), drawing);
	save(join(src.data, "core-plugin-data/rich-code-blocks/settings.json"), rich);
	save(join(src.data, "plugins-state.json"), { version: 1, enabled: { flashcards: true } });
	for (const path of ["debug/session", "drafts", ".env", "core-plugin-data/flashcards/sources/unowned.md", "plugins/unrelated/backend.cjs"]) {
		save(join(src.data, path), "SECRET_UNRELATED");
	}
	const first = fact("n_pair", "Two things make a pair", teaching.id, "prose");
	const second = fact("n_sum", "Two pairs make four", "chat_deleted", "old");
	const external = fact("n_external", "Adding pairs", "src_note");
	const link = { ...first, statement: "A pair is a couple", aliases: ["duo"], provenance: second.provenance };
	const chain = { id: "arg_sum", premises: [first.id, external.id], conclusion: second.id, provenance: first.provenance, createdAt: at };
	const checkpoint = { chatId: "src_note", foldedAt: at };
	const slot = coverageSlots(teaching.messages).find(s => s.message.id === "prose")!;
	const coverage = { chatId: teaching.id, foldedAt: at, fp: slot.fp, tokens: slot.tokens };
	const nodes = [first, second, link, external, link];
	runAs(src, () => graphStore.rewriteLedgers({ nodes, chains: [chain, chain], checkpoints: [checkpoint, checkpoint], coverage: [coverage, coverage] }));
	save(graphFormatFile(src.data), { version: 1 });
	save(positionsFile(src.data), { positions: { n_pair: { x: 12, y: -3 }, arg_sum: { x: 20, y: 10 } }, updatedAt: at });
	save(renderSettingsFile(src.data), DEFAULT_RENDER_SETTINGS);
	save(sourcesFile(src.data), { src_note: { id: "src_note", filePath: "absent/notes.md", importedAt: at, extractions: [extraction] } });
	save(sourceOrganizationFile(src.data), { version: 1, folders: [
		{ id: "folder_empty", name: "Empty", createdAt: at, parentId: null },
		{ id: "folder_notes", name: "Math", createdAt: at, parentId: null, importPath: "absent" },
	], placements: { chat_teach: { folderId: "folder_notes" }, src_note: { folderId: "folder_notes", name: "Addition notes" } } });
	const protectedAgent = { workerRequestConcurrency: 2, fileAccess: { restricted: true, folders: ["~/destination"] } };
	save(dst.settings, { version: 1, general: { autoUpdate: false }, agent: protectedAgent });
	save(join(dst.data, "unrelated"), "keep");
	save(chatFile(bystander, teaching.id), lesson(teaching.id, [newUserMessage("SECRET_BYSTANDER")]));
	const original = readFileSync(chatFile(bystander, teaching.id));
	const exported = await archive(src);
	assert.equal(exported.review.counts.chat, 2);
	assert.equal(exported.review.counts.images, 1);
	assert.ok(exported.review.omissions.includes("credentials"));
	const before = await expand(exported.bytes);
	assert.equal(before.manifest.scope, "workspace");
	assert.doesNotMatch(before.text, /SECRET_|workerRequestConcurrency|fileAccess|operator\.invalid|ARCHIVE_FIXTURE_KEY/);
	assert.ok(!before.text.includes(src.sub));
	const transfer = await upload(dst, exported.bytes);
	const review = await transfer.review();
	assert.equal(review.mode, "restore");
	assert.ok(review.canRestore && review.canApply);
	assert.deepEqual(review.prompts.find(p => p.id === prompt), { id: prompt, text: override, enabled: true });
	assert.deepEqual(review.prompts.find(p => p.id === "system-prompt.md"), { id: "system-prompt.md", text: "", enabled: false });
	assert.ok(!existsSync(chatFile(dst, teaching.id)) && !existsSync(cardsFile(dst)));
	const notices: string[][] = [];
	const unsubscribe = runAs(dst, () => subscribe(event => {
		if (event.type === "workspace-imported") notices.push(event.sections);
	}));
	const applied = await json<ImportResult>(transfer.commit(review));
	unsubscribe();
	assert.deepEqual(notices, [["appearance", "agent"]]);
	assert.deepEqual(applied.sessionIds.sort(), [practice.id, teaching.id]);
	assert.deepEqual(applied.uncovered, []);
	assert.equal(applied.counts.paused, 0);
	const restored = chat(dst, teaching.id);
	assert.equal(restored.version, ARCHIVED_CHAT_VERSION);
	assert.deepEqual(restored.messages, teaching.messages);
	assert.deepEqual(restored.tree, teaching.tree);
	assert.deepEqual(restored.sideChats, teaching.sideChats);
	assert.deepEqual(restored.turns, teaching.turns);
	assert.deepEqual(restored.extractions, teaching.extractions);
	assert.deepEqual(sideConversationEntries(restored), []);
	assert.equal(phaseAt3Lh(restored.messages), "teach");
	assert.equal(danglingQuestionOf(restored.messages)?.toolCallId, "check");
	assert.deepEqual(toLlmMessages(restored.messages), toLlmMessages(teaching.messages));
	assert.deepEqual(projectView(restored.messages), projectView(teaching.messages));
	assert.deepEqual(activeProblemOf(chat(dst, practice.id).messages), { toolCallId: "pose", input: pose });
	await hosted(dst, async () => {
		const id = teaching.id;
		const url = `http://localhost:3000/api/chats/${id}`;
		const view = await json<ChatRecord>(detail(new Request(url), { params: Promise.resolve({ id }) }));
		assert.equal(view.archive, undefined);
		assert.equal(view.imageSnapshots, undefined);
		assert.deepEqual(await json(image(new Request(`${url}/images/${snapshotId}`), { params: Promise.resolve({ id, snapshotId }) })), png);
	});
	runAs(dst, () => {
		assert.deepEqual(graphStore.readNodes(), nodes);
		assert.deepEqual(graphStore.readChains(), [chain, chain]);
		assert.deepEqual(graphStore.readCheckpoints(), [checkpoint, checkpoint]);
		assert.deepEqual(graphStore.readCoverage(), [coverage, coverage]);
		assert.deepEqual(getGraph(graphStore).nodes[0]!.aliases, [link.statement, "duo"]);
		assert.equal(effectiveSettings().agent.tools.explain, false);
	});
	assert.deepEqual(load(dst.settings), { version: 1, general: { autoUpdate: false }, appearance: { theme: "archive-green" },
		agent: { ...protectedAgent, tools: { explain: false }, prompts: { "system-prompt.md": false } } });
	assert.equal(readFileSync(join(dst.prompts, "system-prompt.md"), "utf8"), "");
	assert.equal(readFileSync(join(dst.prompts, prompt), "utf8"), override);
	assert.deepEqual(load(join(dst.themes, "archive-green.json")), load(join(src.themes, "archive-green.json")));
	assert.deepEqual(load(cardsFile(dst)), state);
	assert.equal(readFileSync(join(dirname(cardsFile(dst)), "sources", `${source}.md`), "utf8"), markdown);
	assert.deepEqual(load(join(dst.data, "core-plugin-data/drawing-pad/settings.json")), drawing);
	assert.deepEqual(load(join(dst.data, "core-plugin-data/rich-code-blocks/settings.json")), rich);
	assert.ok(!existsSync(join(dst.data, "plugins-state.json")));
	const after = await expand((await archive(dst)).bytes);
	assert.notEqual(after.manifest.originId, before.manifest.originId);
	// The ON bit needs express consent; all remaining portable data must round-trip exactly.
	assert.deepEqual(before.members.get("settings"), { version: 1, appearance: { theme: "archive-green" },
		agent: { tools: { explain: false }, prompts: { "system-prompt.md": false, [prompt]: true } } });
	before.members.set("settings", { version: 1, appearance: { theme: "archive-green" },
		agent: { tools: { explain: false }, prompts: { "system-prompt.md": false } } });
	assert.doesNotMatch(after.text, /importedMessageIds|importedJobIds|holdId|savedSchemas/);
	assert.deepEqual(after.members, before.members);
	assert.equal(requests, 0);
	await answerImportedQuiz(dst, teaching.id);
	assert.deepEqual(readFileSync(chatFile(bystander, teaching.id)), original);
	assert.deepEqual(readFileSync(chatFile(src, teaching.id)), sourceBytes);
	assert.deepEqual(load(src.settings), settings);
	assert.equal(readFileSync(join(dst.data, "unrelated"), "utf8"), "keep");
	for (const u of [src, dst, bystander]) assert.equal(readFileSync(u.authFile, "utf8"), "{}");
	assert.deepEqual(load(operator), policy);
});

test("operator policy is rechecked; shared-only and fixed slots stay inherited, prompt consent is explicit", async t => {
	t.after(() => save(operator, policy));
	const src = user(), dst = user();
	const pin = { model: { provider: "personal", id: "unsupported" } };
	save(src.settings, { version: 1, models: { strong: pin }, agent: { models: { auditor: pin }, prompts: { [prompt]: true } } });
	save(join(src.prompts, prompt), override);
	save(chatFile(src, "chat_pin"), { ...lesson("chat_pin", []), settings: pin });
	const bytes = (await archive(src)).bytes;
	const first = await upload(dst, bytes);
	const fixed = { ...policy, allowUserModels: false };
	const old = await first.review({ enablePrompts: true });
	save(operator, fixed);
	const stale = await first.commit(old);
	assert.equal(stale.status, 409);
	assert.equal((await stale.json()).code, "preview_stale");
	assert.ok(!existsSync(dst.settings));
	for (const current of [fixed, policy]) {
		save(operator, current);
		const target = current === fixed ? dst : user();
		const transfer = current === fixed ? first : await upload(target, bytes);
		const review = await transfer.review({ enablePrompts: true });
		assert.match(review.warnings.join(" "), /model preference/i);
		await json(transfer.commit(review));
		assert.equal(chat(target, "chat_pin").settings, undefined);
		const record = load(target.settings);
		assert.equal(record.models, undefined);
		assert.equal(record.agent.models, undefined);
		assert.equal(record.agent.tools?.explain, undefined);
		assert.equal(record.agent.prompts[prompt], true);
		const effective = runAs(target, effectiveSettings);
		assert.equal(effective.models.strong?.provider, slot.endpoint);
		assert.equal(effective.agent.tools.explain, true);
		assert.equal(readFileSync(target.authFile, "utf8"), "{}");
	}
});

test("selected lessons carry only their closure; a confirmed link remaps practice but not prose or opaque payloads", async () => {
	const src = user(), dst = user();
	await seedCustomizations(src.data);
	const path = join(src.data, "attachment.md");
	save(path, "PRIVATE_ATTACHMENT_BYTES");
	const pick = { id: "n_shared", name: "Original", statement: "Original phrasing of n_shared" };
	const context = newGraphContextMessage([pick], ["n_shared stays prose"]);
	const teaching = lesson("chat_a", [newUserMessage(`Read \`${path}\``), context,
		{ ...fauxAssistantMessage("First explanation"), id: "first" }, { ...fauxAssistantMessage("More to extract"), id: "later" }, call("check", "quiz", quiz)]);
	const input = { ...pose, target: ["n_shared"], payload: { target: ["n_shared"] } };
	const schema = { $ref: "https://schema.invalid/do-not-load" };
	const pluginProblem = { protocolVersion: 1, pluginId: "offline", typeId: "code", label: "Code", contractVersion: 1, problemId: "problem_1",
		problemSchema: schema, submissionSchema: schema, requiresSubmissionRefinement: false, requiresProcessing: true, input };
	const practice = lesson("chat_b", [call("pose", "problem", pose), reply("pose", "problem", { ok: true }),
		call("custom", "problem_code", input), reply("custom", "problem_code", { pluginProblem })], "practice");
	for (const record of [teaching, practice, lesson("chat_private", [newUserMessage("PRIVATE_CHAT")])]) save(chatFile(src, record.id), record);
	const a = { chatId: teaching.id, messageId: "first" }, b = { chatId: practice.id, messageId: "ask_pose" };
	const shared = { ...fact("n_shared", "Pairs make four", "chat_private", "other"), aliases: ["PRIVATE_ALIAS"] };
	const external = { ...fact("n_external", "External practice target", "src_private"), aliases: ["PRIVATE_PRACTICE_ALIAS"] };
	const extra = fact("n_private", "PRIVATE_NEIGHBOUR", "src_private");
	const sum = fact("n_sum", "Four is even", a.chatId, a.messageId);
	const other = fact("n_other", "A premise", b.chatId, b.messageId);
	const sharedLink = { ...shared, statement: "Two pairs total four", aliases: ["PRIVATE_MIXED"], provenance: [...shared.provenance, a, b] };
	const chain = { id: "arg_shared", premises: [shared.id, other.id], conclusion: sum.id, createdAt: at, provenance: [a, b] };
	const row = coverageSlots(teaching.messages).find(s => s.message.id === "first")!;
	const covered = { chatId: teaching.id, fp: row.fp, tokens: row.tokens, foldedAt: at };
	const obsolete = { ...covered, fp: "0".repeat(64) };
	runAs(src, () => graphStore.rewriteLedgers({ nodes: [shared, extra, external, sharedLink, sum, other],
		chains: [chain, { ...chain, id: "arg_private", premises: [extra.id], provenance: extra.provenance }],
		coverage: [covered, obsolete, { ...covered, chatId: "chat_private" }], checkpoints: [{ chatId: "src_private", foldedAt: at }] }));
	save(sourcesFile(src.data), { src_private: { id: "src_private", filePath: "PRIVATE_SOURCE.md", importedAt: at } });
	const folder = { id: "folder_parent", name: "Math", createdAt: at, parentId: null };
	const child = { ...folder, id: "folder_child", name: "Addition", parentId: folder.id };
	save(sourceOrganizationFile(src.data), { version: 1, folders: [{ ...folder, importPath: "PRIVATE_IMPORT" }, child,
		{ ...folder, id: "folder_other", name: "PRIVATE_FOLDER" }], placements: { chat_a: { folderId: child.id }, src_private: { folderId: folder.id, name: "PRIVATE_TITLE" } } });
	const incoming = { x: 1, y: 2 }, local = { x: 30, y: -50 };
	save(positionsFile(src.data), { updatedAt: at, positions: { n_shared: incoming, n_private: incoming, n_sum: incoming, arg_shared: incoming } });
	const selected = await archive(src, { scope: "sessions", chatIds: [teaching.id, practice.id] });
	assert.deepEqual(selected.review.dependencies.map(d => d.id), [shared.id, external.id]);
	assert.equal(selected.review.counts.chat, 2);
	assert.ok(selected.review.counts.referencedFiles! > 0);
	assert.match(selected.review.warnings.join(" "), /not redaction/i);
	const expanded = await expand(selected.bytes);
	assert.equal(expanded.manifest.scope, "sessions");
	assert.doesNotMatch(expanded.text, /PRIVATE_|chat_private|src_private|n_private|arg_private|SECRET_|archive-green|Saved\.md/);
	assert.ok(expanded.text.includes(path));
	const bare = (n: GraphNode) => ({ ...n, aliases: [], provenance: [] });
	assert.deepEqual(expanded.members.get("nodes"), [bare(shared), bare(external), { ...sharedLink, aliases: [], provenance: [a, b] }, sum, other]);
	assert.deepEqual(expanded.members.get("chains"), [chain]);
	assert.deepEqual(expanded.members.get("organization"), { version: 1, folders: [folder, child], placements: { chat_a: { folderId: child.id } } });
	assert.deepEqual(expanded.members.get("coverage"), [covered, obsolete]);
	assert.deepEqual(expanded.members.get("sessions"), []);
	for (const key of ["settings", "render", "sources", "flashcards", "prompt:system-prompt.md"]) assert.ok(!expanded.members.has(key));
	const canonical = fact("n_local", " PAIRS make   four ", "chat_local", "local");
	const occupied = fact("n_external", "Not the practice target", "chat_local", "local");
	const existing = { ...chain, id: "arg_local", premises: [other.id, canonical.id], provenance: canonical.provenance };
	runAs(dst, () => {
		// Reuse definitions without reserving either incoming chat as a missing local owner.
		graphStore.rewriteLedgers({ nodes: [canonical, occupied, bare(other), bare(sum)], chains: [existing] });
		graphStore.writePositions({ n_local: local, n_external: local, arg_local: local });
	});
	const transfer = await upload(dst, selected.bytes);
	await assert.rejects(transfer.review({ links: [{ id: shared.id, linkTo: sum.id }] }), /400: .*invalid_choices/);
	const defaults = await transfer.review();
	assert.equal(defaults.mode, "merge");
	assert.equal(defaults.canRestore, false);
	const suggestion = defaults.nodes.find(n => n.id === shared.id)!;
	assert.deepEqual(suggestion.suggestions, [canonical.id]);
	assert.equal(suggestion.targetId, shared.id);
	const review = await transfer.review({ links: [{ id: shared.id, linkTo: canonical.id }] });
	const fresh = review.nodes.find(n => n.id === external.id)!.targetId;
	assert.match(fresh, /^n_[0-9a-f]{12}$/);
	assert.equal(review.nodes.find(n => n.id === shared.id)!.targetId, canonical.id);
	const applied = await json<ImportResult>(transfer.commit(review));
	assert.deepEqual(applied.uncovered, [teaching.id]);
	const restored = chat(dst, teaching.id);
	assert.deepEqual(restored.messages[1], { ...context, details: { propositions: [{ ...pick, id: canonical.id }], chains: ["n_shared stays prose"] },
		content: newGraphContextMessage([{ ...pick, id: canonical.id }], ["n_shared stays prose"]).content });
	assert.deepEqual(restored.messages.at(-1), teaching.messages.at(-1));
	const practiceCopy = chat(dst, practice.id);
	const [builtin, , custom, ack] = practiceCopy.messages;
	assert.ok(builtin?.role === "assistant" && builtin.content[0]?.type === "toolCall");
	assert.deepEqual(builtin.content[0].arguments, { ...pose, target: [fresh] });
	assert.ok(custom?.role === "assistant" && custom.content[0]?.type === "toolCall");
	const mapped = { ...input, target: [canonical.id] };
	assert.deepEqual(custom.content[0].arguments, mapped);
	assert.ok(ack?.role === "toolResult");
	assert.deepEqual(ack.details, { pluginProblem: { ...pluginProblem, input: mapped, problemSchema: {}, submissionSchema: {} } });
	assert.deepEqual(practiceCopy.archive?.savedSchemas?.map(s => s.value), [schema, schema]);
	runAs(dst, () => {
		const graph = getGraph(graphStore);
		assert.equal(graph.nodes.find(n => n.id === canonical.id)?.statement, canonical.statement);
		assert.deepEqual(graph.nodes.find(n => n.id === canonical.id)?.provenance, [...canonical.provenance, a, b]);
		assert.deepEqual(graph.nodes.find(n => n.id === occupied.id), occupied);
		assert.deepEqual(graph.nodes.find(n => n.id === fresh), { ...bare(external), id: fresh });
		assert.deepEqual(deriveView(graph).impLinks, [{ id: existing.id, premises: existing.premises, conclusion: sum.id }]);
		assert.deepEqual(graph.chains, [{ ...existing, provenance: [...existing.provenance, a, b] }]);
		assert.deepEqual(graphStore.readPositions(), { n_local: local, n_external: local, arg_local: local, n_sum: incoming });
		assert.deepEqual(graphStore.readCoverage(), [covered]);
		assert.equal(coverageOf(restored.messages, graphStore.readCoverage(), teaching.id).uncoveredCount, 1);
	});
	const portable = await expand((await archive(dst)).bytes);
	assert.match(portable.text, /schema\.invalid/);
	assert.doesNotMatch(portable.text, /savedSchemas|importedMessageIds/);
	const repeat = await upload(dst, selected.bytes);
	const repeated = await repeat.review();
	assert.ok(repeated.sessions.every(s => s.status === "identical"));
	assert.equal(repeated.nodes.find(n => n.id === external.id)!.targetId, fresh);
	assert.deepEqual((await json<ImportResult>(repeat.commit(repeated))).sessionIds, []);
	assert.deepEqual((await expand((await archive(dst)).bytes)).members, portable.members);
	const omit = user();
	runAs(omit, () => graphStore.appendNode(occupied));
	const without = await upload(omit, selected.bytes);
	const noGraph = await without.review({ graph: "omit" });
	assert.match(noGraph.warnings.join(" "), /unbound/i);
	assert.deepEqual((await json<ImportResult>(without.commit(noGraph))).uncovered, [teaching.id]);
	assert.deepEqual(runAs(omit, () => graphStore.readNodes()), [occupied]);
	assert.deepEqual(runAs(omit, () => graphStore.readCoverage()), []);
	assert.ok(!existsSync(sourceOrganizationFile(omit.data)));
});

test("independent same-path notes and divergent schedules copy once, even after re-export", async () => {
	const src = user(), dst = user();
	const { source, markdown } = await seedCustomizations(src.data);
	const state: State = load(cardsFile(src));
	rate(state, 100);
	const local = structuredClone(state);
	rate(local, 200); rate(state, 300);
	save(cardsFile(src), state);
	save(cardsFile(dst), local);
	save(join(dirname(cardsFile(dst)), "sources", source + ".md"), markdown);
	const filePath = "Unit/topic.md";
	const noteId = (path: string) => `src_${createHash("sha256").update(path).digest("hex").slice(0, 12)}`;
	const id = noteId(filePath);
	const note = { id, filePath, importedAt: at, contentFp: "incoming", extractions: [extraction] };
	const prior = { ...note, contentFp: "independent" };
	save(sourcesFile(src.data), { [id]: note });
	save(sourcesFile(dst.data), { [id]: prior });
	save(sourceOrganizationFile(src.data), { version: 1, folders: [], placements: { [id]: { name: "New topic", folderId: null } } });
	const evidence = fact("n_topic", "A topic", id);
	const row = { chatId: id, foldedAt: at };
	runAs(src, () => graphStore.rewriteLedgers({ nodes: [evidence], checkpoints: [row, row] }));
	const exported = await archive(src);
	const { manifest } = await expand(exported.bytes);
	const copyPath = `Imported/${manifest.originId}/topic.md`, copyId = noteId(copyPath);
	const transfer = await upload(dst, exported.bytes);
	const review = await transfer.review();
	assert.equal(review.canRestore, false);
	assert.match(review.warnings.join(" "), /conflicting notes/i);
	assert.match(review.warnings.join(" "), /conflicting flashcards/i);
	await json(transfer.commit(review));
	assert.deepEqual(load(sourcesFile(dst.data)), { [id]: prior, [copyId]: { ...note, id: copyId, filePath: copyPath } });
	assert.deepEqual(load(sourceOrganizationFile(dst.data)).placements, { [copyId]: { name: "New topic", folderId: null } });
	runAs(dst, () => {
		assert.deepEqual(graphStore.readNodes(), [{ ...evidence, provenance: [{ chatId: copyId, messageId: "" }] }]);
		assert.deepEqual(graphStore.readCheckpoints(), [{ ...row, chatId: copyId }, { ...row, chatId: copyId }]);
	});
	const merged: State = load(cardsFile(dst));
	const originalId = state.decks[0]!.propositionIds[0]!;
	const copy = Object.values(merged.propositions).find(p => p.origin === "manual")!;
	assert.deepEqual(merged.propositions[originalId], local.propositions[originalId]);
	assert.deepEqual(copy.schedule, state.propositions[originalId]!.schedule);
	assert.equal(copy.learningCueId, copy.cues[0]!.id);
	assert.notEqual(copy.learningCueId, local.propositions[originalId]!.learningCueId);
	assert.deepEqual(merged.decks[0]!.propositionIds, [originalId, copy.id]);
	assert.deepEqual(merged.reviews.map(r => [r.at, r.propositionId]), [[100, originalId], [200, originalId], [300, copy.id]]);
	assert.equal(merged.revision, local.revision + 1);
	assert.deepEqual(readdirSync(join(dirname(cardsFile(dst)), "sources")), [source + ".md"]);
	const files = [cardsFile(dst), sourcesFile(dst.data), sourceOrganizationFile(dst.data), join(dst.data, ".learning-archives/receipts.json")];
	const before = files.map(file => readFileSync(file));
	const again = await upload(dst, (await archive(src)).bytes);
	const repeated = await again.review();
	assert.equal(repeated.counts.flashcards, undefined);
	await json(again.commit(repeated));
	assert.deepEqual(files.map(file => readFileSync(file)), before);
	assert.equal(runAs(dst, () => graphStore.readCheckpoints()).length, 2);
});

test("partial legacy job history keeps orphan files and missing-file markers without inventing a worker", async () => {
	const src = user(), dst = user();
	const result = { brief: "Stored research", sources: [] };
	const job: JobRecord = { id: "job_old", chatId: "chat_a", kind: "research", toolCallId: "research", status: "done", activity: "finished", createdAt: at, updatedAt: at, result };
	const missing = { ...job, toolCallId: "other", id: "job_missing" };
	const orphan = { ...job, chatId: "chat_deleted", id: "job_orphan" };
	const history = [call("research", "research", {}), reply("research", "research", null, `Dispatched (job ${job.id}).`), buildSubagentSteer(job, result),
		call("other", "research", {}), reply("other", "research", null, `Dispatched (job ${missing.id}).`), buildSubagentSteer(missing, result)];
	save(chatFile(src, job.chatId), lesson(job.chatId, history));
	for (const j of [job, orphan]) save(join(src.jobs, j.id + ".json"), j);
	const exported = await archive(src);
	assert.match(exported.review.warnings.join(" "), /job_missing/);
	assert.match(exported.review.warnings.join(" "), /chat_deleted/);
	const subset = await expand((await archive(src, { scope: "sessions", chatIds: [job.chatId] })).bytes);
	assert.deepEqual(subset.members.get("job:job_old"), job);
	assert.ok(!subset.members.has("job:job_orphan"));
	const transfer = await upload(dst, exported.bytes);
	await json(transfer.commit(await transfer.review()));
	assert.deepEqual(chat(dst, job.chatId).messages, chat(src, job.chatId).messages);
	assert.equal(chat(dst, job.chatId).archive?.holdId, undefined);
	assert.deepEqual(readdirSync(dst.jobs).sort(), ["job_old.json", "job_orphan.json"]);
	assert.deepEqual(runAs(dst, () => jobStore.getJob(job.id)), job);
	assert.deepEqual(runAs(dst, () => jobStore.getJob(orphan.id)), orphan);
	assert.ok(!existsSync(chatFile(dst, orphan.chatId)));
});

test("an enabled core plugin blocks publication of its cached data without partially writing the workspace", async () => {
	const src = user(), dst = user();
	await seedCustomizations(src.data);
	save(chatFile(src, "chat_a"), lesson("chat_a", [newUserMessage("Arithmetic")]));
	const transfer = await upload(dst, (await archive(src)).bytes);
	const review = await transfer.review();
	assert.equal(review.counts.flashcards, 1);
	const state = join(dst.data, "plugins-state.json");
	save(state, { version: 1, enabled: { flashcards: true } });
	const blocked = await transfer.commit(review);
	assert.equal(blocked.status, 409);
	assert.equal((await blocked.json()).code, "workspace_busy");
	for (const file of [chatFile(dst, "chat_a"), dst.settings, cardsFile(dst)]) assert.ok(!existsSync(file));
	assert.equal(load(state).enabled.flashcards, true);
	save(state, { version: 1, enabled: { flashcards: false } });
	await json(transfer.commit(review));
	assert.deepEqual(load(cardsFile(dst)), load(cardsFile(src)));
	assert.equal(load(state).enabled.flashcards, false);
});
