import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { ArchiveHold, LhMessage, PluginQuestionSnapshot } from "../src/core/index.ts";

const root = mkdtempSync(join(tmpdir(), "lh-archive-client-"));
process.env.LH_DATA_DIR = root;
process.env.LH_AUTH_FILE = join(root, "auth.json");
writeFileSync(process.env.LH_AUTH_FILE, "{}");
after(() => rmSync(root, { recursive: true, force: true }));

// Load the app dependency graph only after installing isolated configuration.
const { SessionModel } = await import("../components/session-core.ts");
const { dismissedAnswer, newAnswerResult, newGraphContextMessage, newUserMessage } = await import("../src/core/index.ts");
const hold: ArchiveHold = { id: "token-a", pendingJobs: 0, handoff: false, continuation: true };
const call = {
	id: "a", role: "assistant", timestamp: 1, stopReason: "toolUse",
	content: [{ type: "toolCall", id: "t", name: "research", arguments: { topic: "test" } }],
	api: "openai-completions", provider: "fixture", model: "fixture",
	usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0,
		cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } },
} satisfies LhMessage;
const owed = [call, newAnswerResult("t", "research", { ok: true })];
const importedMessageIds = owed.map(m => m.id);
const seed = { chatId: "fixture", initialMessages: owed, archiveHold: hold, importedMessageIds };
const released = { messages: owed, importedMessageIds, archiveDeliveryPending: false, turnInFlight: false };
const url = "/api/chats/fixture";

test("a paused chat cannot post, steer, dismiss, retry or continue, even from stale callbacks", async () => {
	const requests: string[] = [];
	const model = new SessionModel({ ...seed, fetch: async input => { requests.push(String(input)); return new Response(null, { status: 412 }); } });
	assert.equal(SessionModel.needsContinuation(owed), true);
	assert.equal(model.inputBlocked(), true);
	await model.continueIfOwed(owed);
	let settled = 0;
	for (const input of [{ type: "text", text: "hello" }, { type: "continue" }, { type: "retry" }, { type: "next" }] as const) {
		assert.equal(await model.send(input, undefined, undefined, () => settled++), false);
	}
	assert.equal(await model.steer("hello", undefined, undefined, () => settled++), false);
	await model.dismissQuestion("t", dismissedAnswer("quiz", "Question?"));
	await model.dismissProblem("p");
	await model.resumeArchive("obsolete-token");
	assert.equal(settled, 5);
	assert.deepEqual(requests, []);
	assert.deepEqual(model.getState().nativeMessages, owed);
});

test("late reads, rejected appends and stats cannot roll back hold/provenance or mark a local continuation imported", async () => {
	const slow = Promise.withResolvers<Response>();
	const prefix = { ...call, id: "prefix", content: [{ type: "text", text: "local" }] } as LhMessage;
	const suffix = { ...call, id: "suffix", content: [{ type: "text", text: "imported" }] } as LhMessage;
	const current = { messages: [prefix, suffix], archiveHold: hold, importedMessageIds: [suffix.id] };
	let reads = 0;
	const model = new SessionModel({ chatId: "fixture", initialMessages: [prefix], fetch: async () => {
		if (++reads === 1) return slow.promise;
		return Response.json(reads === 2 ? current : { messages: [suffix], importedMessageIds: [] });
	} });
	const stale = model.readRecord();
	await model.readRecord({ adoption: "append" });
	assert.equal(await model.readRecord({ adoption: "append" }), undefined);
	await model.readStats();
	slow.resolve(Response.json({ messages: [prefix] }));
	assert.equal(await stale, undefined);
	assert.equal(model.getState().archiveHold?.id, hold.id);
	model.applyWireEvent({ type: "message_end", message: { ...prefix, id: "fresh", content: [{ type: "text", text: "fresh" }] } });
	const text = model.getState().messages.flatMap(m => m.parts).filter(p => p.type === "text");
	assert.deepEqual(text.map(p => [p.text, !!p.imported]), [["local", false], ["imported", true], ["fresh", false]]);
	model.setMessages(current.messages, undefined, undefined, undefined, { importedMessageIds: [suffix.id] });
	assert.equal(model.inputBlocked(), false);
	assert.equal(model.getState().messages.flatMap(m => m.parts).find(p => p.text === "imported")?.imported, true);
});

test("an opening topic requires current empty local history; a graph pick alone is not a conversation", async () => {
	const marker = newGraphContextMessage([], []);
	const canonical = Promise.withResolvers<Response>();
	const model = new SessionModel({ chatId: "fixture", initialMessages: [marker], fetch: async () => canonical.promise });
	const reading = model.refreshRecord();
	assert.equal(model.openingAllowed(), false);
	canonical.resolve(Response.json({ messages: [marker], turnInFlight: false }));
	await reading;
	assert.equal(model.openingAllowed(), true);
	model.setCompacting(true);
	assert.equal(model.openingAllowed(), false);
	model.setCompacting(false);
	model.setMessages([marker], undefined, undefined, undefined, { importedMessageIds: [marker.id] });
	assert.equal(model.openingAllowed(), false, "an imported empty conversation cannot consume a stale URL prompt");
	model.setMessages([marker, newUserMessage("already saved")], undefined, undefined, undefined, {});
	assert.equal(model.openingAllowed(), false);
});

test("an import fences a stale mount read immediately; network failure stays read-only until a successful refresh", async () => {
	const stale = Promise.withResolvers<Response>();
	let reads = 0;
	const model = new SessionModel({ chatId: "fixture", initialMessages: [], fetch: async () => {
		if (++reads === 1) return stale.promise;
		if (reads === 2) throw new Error("offline");
		return Response.json({ ...released, archiveHold: hold });
	} });
	const opening = model.refreshRecord();
	await model.refreshRecord();
	stale.resolve(Response.json({ messages: [] }));
	assert.equal(await opening, undefined);
	assert.equal(model.getState().refresh, "failed");
	assert.equal(model.openingAllowed(), false);
	assert.equal(await model.send({ type: "text", text: "stale" }), false);
	await model.refreshRecord();
	assert.equal(model.getState().archiveHold?.id, hold.id);
	assert.equal(model.inputBlocked(), true);
});

test("refresh adopts a synced transcript and hold together without continuing the imported turn", async () => {
	const opening = newUserMessage("What changed?");
	const messages = [opening, ...owed];
	const requests: string[] = [];
	const model = new SessionModel({ chatId: "fixture", initialMessages: [opening], fetch: async input => {
		requests.push(String(input));
		return Response.json({ ...released, messages, archiveHold: hold });
	} });
	assert.equal(model.inputBlocked(), false);
	const record = await model.refreshRecord();
	assert.ok(record);
	const state = model.getState();
	assert.deepEqual(state.canonicalMessages, messages);
	assert.deepEqual(state.nativeMessages, messages);
	assert.deepEqual(state.importedMessageIds, importedMessageIds);
	assert.deepEqual(state.archiveHold, hold);
	assert.equal(model.inputBlocked(), true);
	await model.continueIfOwed(record.messages);
	assert.equal(await model.send({ type: "text", text: "stale input" }), false);
	assert.deepEqual(requests, [url]);
});
test("only the releasing tab continues once after canonical sync, even if record-changed beats the acknowledgement", async () => {
	const ack = Promise.withResolvers<Response>();
	const calls: string[] = [];
	const bodies: unknown[] = [];
	const model = new SessionModel({ ...seed, fetch: async (input, init) => {
		calls.push(String(input));
		if (init?.method === "POST") bodies.push(JSON.parse(String(init.body)));
		if (input === `${url}/archive-resume`) return ack.promise;
		if (input === "/api/chat") return Response.json({ ok: true });
		if (input === `${url}/stream`) return new Response("data: [DONE]\n\n");
		return Response.json(released);
	} });
	const action = model.resumeArchive(hold.id);
	await model.resumeArchive(hold.id);
	await model.refreshRecord();
	await model.continueIfOwed(owed);
	assert.deepEqual(calls, [`${url}/archive-resume`, url]);
	ack.resolve(Response.json({ released: true, importedMessageIds, archiveDeliveryPending: false }));
	await action;
	await model.continueIfOwed(owed);
	assert.deepEqual(calls.slice(0, 4), [`${url}/archive-resume`, url, url, "/api/chat"]);
	assert.deepEqual(bodies, [{ holdId: hold.id }, { chatId: "fixture", input: { type: "continue" } }]);
	assert.equal(model.getState().archiveHold, undefined);
	assert.equal(model.inputBlocked(), false);
});

for (const [name, ack, record] of [
	["lost race", { released: false }, released],
	["pending delivery in acknowledgement", { released: true, archiveDeliveryPending: true }, released],
	["pending delivery in canonical record", { released: true }, { ...released, archiveDeliveryPending: true }],
	["newer hold", { released: true }, { ...released, archiveHold: { ...hold, id: "new" } }],
	["turn already running", { released: true }, { ...released, turnInFlight: true }],
	["compaction", { released: true }, { ...released, compacting: true }],
	["saved failure", { released: true }, { ...released, turnError: "Could not save" }],
	["different tail", { released: true }, { ...released, messages: [...owed, newUserMessage("later")] }],
] as const) test(`resume skips inference: ${name}`, async () => {
	const requests: string[] = [];
	const model = new SessionModel({ ...seed, fetch: async input => {
		requests.push(String(input));
		return Response.json(input === url ? record : { importedMessageIds, ...ack });
	} });
	await model.resumeArchive(hold.id);
	await model.continueIfOwed(owed);
	assert.deepEqual(requests, [`${url}/archive-resume`, url]);
	assert.deepEqual(model.getState().canonicalMessages, record.messages);
});

test("resume cannot use a refused, failed or detached canonical read as permission", async () => {
	for (const mode of ["denied", "offline", "detached"] as const) {
		const calls: string[] = [];
		const model = new SessionModel({ ...seed, fetch: async input => {
			calls.push(String(input));
			if (input === url) return new Response(null, { status: 503 });
			return Response.json({ released: true }, { status: mode === "denied" ? 412 : 200 });
		} });
		const action = model.resumeArchive(hold.id);
		if (mode === "detached") model.stop();
		await action;
		assert.equal(calls.includes("/api/chat"), false);
		assert.equal(model.getState().archiveHold?.id, hold.id);
		assert.equal(model.getState().archiveResuming, false);
		if (mode !== "detached") assert.ok(model.getState().archiveError);
	}
});

test("a reconnect or new tab never continues the released archive tail, but new local work is unaffected", async () => {
	const posts: string[] = [];
	const model = new SessionModel({ chatId: "fixture", initialMessages: owed, importedMessageIds, fetch: async input => {
		posts.push(String(input)); return new Response("refused", { status: 412 });
	} });
	await model.continueIfOwed(owed);
	assert.deepEqual(posts, []);
	const local = [...owed, { ...call, id: "local" }, newAnswerResult("t", "research", { ok: true })];
	model.setMessages(local, undefined, undefined, undefined, { importedMessageIds });
	await model.continueIfOwed(owed);
	assert.deepEqual(posts, []);
	await model.continueIfOwed(local);
	assert.deepEqual(posts, ["/api/chat"]);
});

test("imported plugin calls cannot be submitted even with stale available status; explicit dismissal still works", async () => {
	const occurrence = { messageId: "a", contentIndex: 0, toolCallId: "t", toolName: "code" };
	const snapshot: PluginQuestionSnapshot = { protocolVersion: 1, pluginId: "fixture", typeId: "code", label: "Code", variant: "probe", questionId: "q1", contractVersion: 1, occurrence, input: { question: "Question", payload: {} }, questionSchema: { type: "object" }, answerSchema: { type: "string" }, showThinking: false, requiresAnswerRefinement: false };
	const question = { ...call, content: [{ type: "toolCall", id: "t", name: "code", arguments: snapshot.input }], lhQuestions: { "0": snapshot } } as LhMessage;
	const requests: string[] = [];
	const model = new SessionModel({ chatId: "fixture", initialMessages: [question], importedMessageIds: ["a"], fetch: async input => {
		requests.push(String(input));
		return Response.json({ messages: [question], importedMessageIds: ["a"], pluginQuestionAvailability: { questionId: "q1", status: "available" } });
	} });
	await model.reconcile();
	assert.equal(await model.send({ type: "plugin-question-answer", questionId: "q1", occurrence, answer: "value" }), false);
	await model.dismissPluginQuestion(occurrence, "q1");
	assert.deepEqual(requests, [url, `${url}/dismiss`, url]);
});

test("a stale submit refused as archive_held drops its preview and adopts the hold without retrying", async () => {
	const requests: string[] = [];
	const model = new SessionModel({ chatId: "fixture", initialMessages: [], fetch: async input => {
		requests.push(String(input));
		if (input === url) return Response.json({ ...released, archiveHold: hold });
		return Response.json({ code: "archive_held" }, { status: 412 });
	} });
	assert.equal(await model.send({ type: "text", text: "stale draft" }, () => assert.fail("not accepted")), false);
	assert.equal(model.getState().archiveHold?.id, hold.id);
	assert.deepEqual(model.getState().nativeMessages, owed);
	assert.deepEqual(requests, ["/api/chat", url]);
});

test("a refresh while waiting out a 409 invalidates the old input instead of replaying it over imported history", async () => {
	const conflict = Promise.withResolvers<Response>();
	let posts = 0;
	const model = new SessionModel({ chatId: "fixture", initialMessages: [], pollMs: 1, waitMaxMs: 2, fetch: async input => {
		if (input === "/api/chat") { posts++; return conflict.promise; }
		if (input === url) return Response.json({ ...released, archiveHold: hold });
		return Response.json({ turnInFlight: false });
	} });
	const submitted = model.send({ type: "text", text: "old input" }, () => assert.fail("not accepted"));
	await model.refreshRecord();
	conflict.resolve(new Response("busy", { status: 409 }));
	assert.equal(await submitted, false);
	assert.equal(posts, 1);
	await model.refreshRecord();
	assert.equal(model.getState().archiveHold?.id, hold.id);
});

test("a side ask prepared before a refresh stays blocked after it has finished", async () => {
	const model = new SessionModel({ chatId: "fixture", initialMessages: [], fetch: async () => Response.json(released) });
	const before = model.getState().refreshTicket;
	await model.refreshRecord();
	assert.equal(model.inputBlocked(before), true);
	assert.equal(model.inputBlocked(model.getState().refreshTicket), false);
});

test("a direct continuation cannot bypass the release winner on a reopened archive", async () => {
	let requests = 0;
	const model = new SessionModel({ chatId: "fixture", initialMessages: owed, importedMessageIds, fetch: async () => {
		requests++; return new Response(null, { status: 412 });
	} });
	assert.equal(await model.send({ type: "continue" }), false);
	assert.equal(requests, 0);
});

test("an imported practice acknowledgement makes its local call inert without disabling a later local pose", async () => {
	const input = { statement: "Implement f", mode: "composition", modelSolution: "Historical solution", payload: {} };
	const pluginProblem = {
		protocolVersion: 1, problemId: "p-one", pluginId: "coding", typeId: "code", label: "Code", contractVersion: 1,
		input, problemSchema: { type: "object" }, submissionSchema: { type: "string" }, requiresSubmissionRefinement: false, requiresProcessing: true,
	};
	const occurrence = { messageId: call.id, contentIndex: 0, toolCallId: "t", toolName: "coding_problem" };
	const pose: LhMessage = { ...call, content: [{ type: "toolCall", id: "t", name: "coding_problem", arguments: input }] };
	const ack: LhMessage = { id: "ack", role: "toolResult", toolCallId: "t", toolName: "coding_problem", content: [], isError: false, timestamp: 2, details: { pluginProblem } };
	const posts: string[] = [];
	const model = new SessionModel({ chatId: "fixture", initialMessages: [pose], fetch: async request => {
		if (request === url) return Response.json({ messages: [pose, ack], importedMessageIds: [ack.id], pluginProblemAvailability: { problemId: "p-one", status: "available" } });
		posts.push(String(request));
		return new Response("fixture refusal", { status: 400 });
	} });
	await model.readRecord({ adoption: "append" });
	const historical = model.getState().messages.flatMap(m => m.parts).find(part => part.pluginProblem);
	assert.equal(historical?.imported, true);
	assert.equal(await model.send({ type: "plugin-problem-submission", occurrence, problemId: "p-one", submission: "answer" }), false);
	assert.deepEqual(posts, []);
	const localPose = { ...pose, id: "local-pose" };
	const localAck = { ...ack, id: "local-ack", details: { pluginProblem: { ...pluginProblem, problemId: "p-two" } } };
	model.setMessages([pose, ack, localPose, localAck], undefined, undefined, { problemId: "p-two", status: "available" }, { importedMessageIds: [ack.id] });
	await model.send({ type: "plugin-problem-submission", occurrence: { ...occurrence, messageId: localPose.id }, problemId: "p-two", submission: "answer" });
	assert.deepEqual(posts, ["/api/chat"]);
});

test("first lesson opens once under StrictMode, but a stale page refreshed into a hold never consumes its opening topic", async () => {
	// Load the browser fixture after installing the isolated test configuration.
	const { default: React } = await import("react");
	const { Chat } = await import("../components/chat.tsx");
	const { mountPluginChrome } = await import("./helpers/plugin-chrome.tsx");
	const { stashOpeningPrompt, readOpeningPromptEntry } = await import("../components/opening-prompt.ts");
	const saved = ["React", "ResizeObserver", "sessionStorage"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
	const values = new Map<string, string>();
	const storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
		getItem: key => values.get(key) ?? null,
		setItem: (key, value) => { values.set(key, value); },
		removeItem: key => { values.delete(key); },
	};
	Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: storage });
	Object.assign(globalThis, { React, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } });
	const posts: unknown[] = [];
	try {
		for (const held of [true, false]) {
			const messages: LhMessage[] = [];
			assert.equal(stashOpeningPrompt("fixture", "Teach me logic"), true);
			const fixture = await mountPluginChrome({ activate() {} }, React.createElement(Chat, {
				chatId: "fixture", title: "Logic", initialMessages: [], initialConfigured: true,
			}), {
				strictMode: true, pathname: "/chat/fixture",
				prepareDom({ window }) {
					const prototype = window.HTMLElement.prototype;
					const overrides = [
						[window, "location", { value: new URL("http://fixture/chat/fixture") }],
						[window, "localStorage", { value: storage }],
						[prototype, "getAnimations", { value: () => [] }],
						[prototype, "offsetWidth", { get() { return 900; } }],
					] as const;
					const previous = overrides.map(([object, key, descriptor]) => {
						const before = Object.getOwnPropertyDescriptor(object, key);
						Object.defineProperty(object, key, { configurable: true, ...descriptor });
						return { object, key, before };
					});
					return () => {
						for (const { object, key, before } of previous) {
							if (before) Object.defineProperty(object, key, before);
							else Reflect.deleteProperty(object, key);
						}
					};
				},
				fetch: async (input, init) => {
					if (init?.method === "POST") posts.push(JSON.parse(String(init.body)));
					if (input === "/api/chat") {
						messages.push(newUserMessage("Teach me logic"));
						return Response.json({ ok: true });
					}
					if (input === `${url}/stream`) return new Response("data: [DONE]\n\n");
					if (input === url) return Response.json({ id: "fixture", messages, turnInFlight: false,
						...(held ? { archiveHold: { ...hold, pendingJobs: 1, continuation: false }, importedMessageIds: [] } : {}) });
					if (input === "/api/models") return Response.json({ providers: [], models: [], slots: {}, allowUserModels: false });
					if (input === `${url}/side-chats`) return Response.json({ threads: [], answering: {} });
					if (input === "/api/jobs?chatId=fixture") return Response.json({ jobs: [], turnInFlight: false });
					return Response.json({});
				},
			});
			try {
				if (held) {
					assert.deepEqual(posts, []);
					assert.equal(readOpeningPromptEntry("fixture")?.attempted, false);
					assert.match(fixture.document.querySelector('[data-testid="archive-hold"]')?.textContent ?? "", /incur charges/);
					assert.equal(fixture.document.querySelector('[data-testid="archive-resume"]')?.textContent, "Resume imported session");
					assert.equal(fixture.document.querySelector('[data-testid="composer"]'), null);
				} else {
					assert.deepEqual(posts, [{ chatId: "fixture", input: { type: "text", text: "Teach me logic" } }]);
					assert.equal(readOpeningPromptEntry("fixture"), undefined);
				}
			} finally { await fixture.close(); }
		}
	} finally {
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	}
});
