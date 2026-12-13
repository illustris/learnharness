import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { createAssistantMessageEventStream, createFauxCore, fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";
import type { PiEngine } from "../src/agent/models.ts";
import type { CompactionDeps } from "../src/server/compaction.ts";
import { runAs, scopedUserTag } from "../src/core/user-context.ts";
import { subscribe } from "../src/core/event-bus.ts";
import { newUserMessage } from "../src/core/native-messages.ts";
import { activeCompactionOf } from "../src/core/compaction.ts";
import { runningTurn } from "../src/server/turn-runs.ts";
import { isTurnRunning } from "../src/server/turn-liveness.ts";
import { isJobLive } from "../src/agent/subagents/aborts.ts";
import { assertWorkspaceWrite, claimWorkspaceUse, withArchiveCut, withWorkspaceUse } from "../src/core/workspace-use.ts";

// Install isolated hosted roots before importing config, stores or composition.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-archive-work-"));
const originalEnv = process.env;
const originalFetch = globalThis.fetch;
process.env = {
	NODE_ENV: "test", HOME: root, LH_DATA_DIR: path.join(root, "data"), LH_AUTH_FILE: path.join(root, "auth.json"),
	...(originalEnv.NODE_TEST_CONTEXT ? { NODE_TEST_CONTEXT: originalEnv.NODE_TEST_CONTEXT } : {}),
	...(originalEnv.NODE_OPTIONS ? { NODE_OPTIONS: originalEnv.NODE_OPTIONS } : {}),
	LH_OIDC_ISSUER: "https://issuer.invalid", LH_OIDC_CLIENT_ID: "learnharness",
};
fs.writeFileSync(path.join(root, "auth.json"), "{}");
globalThis.fetch = async () => { throw new Error("Unexpected network request in archive work test"); };
after(() => {
	globalThis.fetch = originalFetch;
	process.env = originalEnv;
	fs.rmSync(root, { recursive: true, force: true });
});

// Static composition imports would capture the real data root before isolation.
const { userPaths } = await import("../config.ts");
const { stores } = await import("../src/server/stores.ts");
const { chatStore, graphStore, jobStore } = stores;
const { saveKey } = await import("../src/server/keys.ts");
const { handleChatInput } = await import("../src/server/chat-handler.ts");
const { runPiTurn } = await import("../src/server/pi/ui-stream.ts");
const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { createSideChatService } = await import("../src/server/side-chat.ts");
const { ensureCompacted, kickCompaction, awaitCompaction, compactionInFlight } = await import("../src/server/compaction.ts");
const { createJobRunner } = await import("../src/agent/subagents/runner.ts");
const { createExtractionPipeline, abortExtraction, extractionStatuses, isChatExtractionRunning } = await import("../src/agent/subagents/extraction.ts");

const a = { sub: "alice" }, b = { sub: "bob" };
const owners = [a, b];
const timeout = { timeout: 10_000 };

function gate() {
	const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
	return {
		entered: entered.promise, release: resume.resolve,
		wait() { entered.resolve(); return resume.promise; },
	};
}

function engine(...responses: FauxResponseStep[]): PiEngine {
	const faux = createFauxCore({});
	faux.setResponses(responses);
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}

function sharedChat() {
	const chat = runAs(a, () => chatStore.createChat("Same native ID"));
	runAs(b, () => {
		const directory = userPaths().chats;
		fs.mkdirSync(directory, { recursive: true });
		fs.writeFileSync(path.join(directory, `${chat.id}.json`), JSON.stringify(chat));
	});
	return chat.id;
}

function cut(user: typeof a) {
	return runAs(user, () => withArchiveCut(async () => scopedUserTag()));
}

function busy(user: typeof a) {
	return assert.rejects(cut(user), { status: 409, code: "workspace_busy" });
}

test("turn admission, detached output and post-terminal unwind all exclude a cut, not another user", timeout, async () => {
	const id = sharedChat();
	const answer = gate(), unwind = gate();
	const model = engine(async () => { await answer.wait(); return fauxAssistantMessage("Saved reply"); });
	const launch = runAs(a, () => {
		assert.ok(saveKey("OPENAI_API_KEY", "sk-synthetic-archive-test-only").ok);
		chatStore.saveSettings(id, { model: { provider: "openai", id: "gpt-5" } });
		return handleChatInput(id, { type: "text", text: "Question" }, options => {
			const agent = createTeacherAgent(undefined, { ...options, engine: model, tools: {} });
			const proceed = agent.continue.bind(agent);
			agent.continue = async () => {
				await proceed();
				await unwind.wait();
				throw new Error("Synthetic failure after agent_end");
			};
			return agent;
		});
	});
	try {
		await busy(a); // before the first preflight await returns
		assert.equal((await launch).status, 200);
		await answer.entered;
		const handle = runAs(a, () => runningTurn(id))!;
		await handle.subscribe().cancel();
		assert.equal(runAs(b, () => runningTurn(id)), undefined);
		assert.equal(await cut(b), b.sub);
		await busy(a);
		const wire = new Response(handle.subscribe()).text();
		answer.release();
		await unwind.entered;
		assert.match(await wire, /Saved reply/);
		assert.equal(runAs(a, () => chatStore.getChat(id)?.turns?.length), 1);
		assert.equal(runAs(a, () => isTurnRunning(id)), false);
		assert.equal(runAs(b, () => chatStore.getChat(id)?.messages.length), 0);
		await busy(a); // neither [DONE] nor unregistering a view ends the loop
	} finally {
		answer.release(); unwind.release(); await drain();
	}
	assert.equal(await cut(a), a.sub);
});

test("a failed launch releases the turn; loop rejection and failed settlement still hand off child work", timeout, async () => {
	const chat = runAs(a, () => chatStore.createChat("Launch failure"));
	const response = await runAs(a, () => {
		assert.ok(saveKey("OPENAI_API_KEY", "sk-synthetic-archive-test-only").ok);
		chatStore.saveSettings(chat.id, { model: { provider: "openai", id: "gpt-5" } });
		return handleChatInput(chat.id, { type: "text", text: "Input" }, () => { throw new Error("Failed to construct"); });
	});
	assert.equal(response.status, 500);
	assert.equal(runAs(a, () => isTurnRunning(chat.id)), false);
	assert.equal(await cut(a), a.sub);

	const loop = gate(), child = gate();
	let work: Promise<void> | undefined;
	const handle = await runAs(a, () => withWorkspaceUse(() => {
		const agent = createTeacherAgent(undefined, { engine: engine(), tools: {} });
		agent.continue = async () => { await loop.wait(); throw new Error("Rejected loop"); };
		return runPiTurn({ agent, onFinish() { throw new Error("Failed to persist"); }, onSettleFailure() {
			work = withWorkspaceUse(async () => { await child.wait(); assertWorkspaceWrite(); });
			throw new Error("Failed after handoff");
		} });
	}));
	try {
		await loop.entered;
		await busy(a);
		const wire = new Response(handle.subscribe()).text();
		loop.release();
		assert.match(await wire, /\[DONE\]/);
		await child.entered;
		await busy(a);
	} finally {
		loop.release(); child.release(); await work;
	}
	assert.equal(await cut(a), a.sub);
});

test("side preflight and detached answer survive cancellation of views and wait for provider abort settlement", timeout, async () => {
	const id = sharedChat();
	const question = { anchor: { messageId: "lesson", partId: "lesson-t0", blockIndex: 0, blockText: "Lesson" }, text: "Why?", quotes: [] };
	for (const user of owners) runAs(user, () => chatStore.saveMessages(id, [{ ...fauxAssistantMessage("Lesson"), id: "lesson" }]));
	const ready = gate(), streams = owners.map(() => createAssistantMessageEventStream());
	const service = createSideChatService({ chatStore, instructions: () => "Clarify", beforeAsk: ready.wait,
		engineFor: async () => {
			const stream = streams[scopedUserTag() === a.sub ? 0 : 1]!;
			return { ...engine(), streamFn: () => stream };
		},
	});
	const requests = owners.map(user => runAs(user, () => service.ask(id, question)));
	await ready.entered;
	await busy(a);
	ready.release();
	for (const response of await Promise.all(requests)) {
		assert.equal(response.status, 200);
		await response.body!.cancel();
	}
	const thread = runAs(a, () => service.list(id)!.threads[0]!.id);
	const pending = owners.map(user => runAs(user, () => service.settled(id, thread)));
	assert.ok(runAs(a, () => service.stop(id, thread)));
	await busy(a);
	streams[0]!.push({ type: "error", reason: "aborted", error: fauxAssistantMessage("Stopped", { stopReason: "aborted" }) });
	await pending[0];
	assert.equal(runAs(a, () => service.list(id)!.threads[0]!.messages.at(-1)?.stopped), true);
	assert.equal(await cut(a), a.sub);
	await busy(b);
	streams[1]!.push({ type: "done", reason: "stop", message: fauxAssistantMessage("Other answer") });
	await pending[1];
	const saved = runAs(b, () => chatStore.getChat(id)!);
	const reply = saved.sideChats![0]!.messages.at(-1)!;
	assert.equal(reply.text, "Other answer");
	assert.equal(saved.turns?.[0]?.messageId, reply.id);
	assert.equal(await cut(b), b.sub);
});

test("manual and settle-kick compactions hold independent cuts through marker, usage and failure cleanup", timeout, async () => {
	const id = sharedChat(), manual = gate(), background = gate();
	for (const user of owners) runAs(user, () => chatStore.saveMessages(id, [
		...Array.from({ length: 3 }, () => newUserMessage("x".repeat(100_000))), newUserMessage("recent"),
	]));
	const deps: CompactionDeps = { chatStore, engine: engine(), kind: "teach", modelId: "faux:test", thresholdTokens: 1_000, systemPromptTokens: 0,
		summarize: async () => {
			if (scopedUserTag() === b.sub) { await background.wait(); throw new Error("Synthetic summary failure"); }
			await manual.wait();
			return { summary: "Saved summary", usage: fauxAssistantMessage("Summary").usage };
		},
	};
	const checks: Promise<void>[] = [];
	const off = owners.map(user => runAs(user, () => subscribe(event => {
		if (event.type === "compaction-changed" && !event.running) checks.push(busy(user));
	})));
	const first = runAs(a, () => ensureCompacted(deps, id));
	await busy(a);
	await runAs(b, () => withWorkspaceUse(() => kickCompaction(() => deps, id)));
	const second = runAs(b, () => awaitCompaction(id));
	try {
		await Promise.all([manual.entered, background.entered]);
		await busy(a); await busy(b);
		manual.release(); await first;
		assert.equal(await cut(a), a.sub);
		const saved = runAs(a, () => chatStore.getChat(id)!);
		const marker = activeCompactionOf(saved.messages);
		assert.ok(marker);
		assert.equal(saved.turns?.[0]?.messageId, marker.id);
		assert.ok(runAs(b, () => compactionInFlight(id)));
		await busy(b);
	} finally {
		manual.release(); background.release();
		await Promise.all([first, second]);
		for (const stop of off) stop();
	}
	await Promise.all(checks);
	assert.equal(checks.length, 2);
	assert.equal(runAs(b, () => compactionInFlight(id)), false);
	assert.equal(runAs(b, () => chatStore.getChat(id)?.turns?.length ?? 0), 0);
	assert.equal(await cut(b), b.sub);
});

test("same job ID bills each owner separately and protects the late usage flush even when it throws", timeout, async () => {
	const chatId = sharedChat();
	const job = runAs(a, () => jobStore.createJob({ chatId, kind: "research", toolCallId: "call", input: { question: "Offline?" } }));
	runAs(b, () => {
		const directory = userPaths().jobs;
		fs.mkdirSync(directory, { recursive: true });
		fs.writeFileSync(path.join(directory, `${job.id}.json`), JSON.stringify(job));
	});
	const prepare = gate(), first = gate(), second = gate(), delivery = Promise.withResolvers<void>();
	const flushes: Promise<void>[] = [];
	const runner = createJobRunner({ chatStore, claimWorkspaceUse, prepareModels: prepare.wait, deliver: () => delivery.promise,
		jobStore: { ...jobStore, updateJob(id, patch) {
			if (patch.usage && jobStore.getJob(id)?.status === "done") {
				const user = scopedUserTag() === a.sub ? a : b;
				flushes.push(busy(user));
				if (user === a) throw new Error("Late usage failure");
			}
			return jobStore.updateJob(id, patch);
		} },
		engineFor: () => {
			const user = scopedUserTag();
			return engine(fauxAssistantMessage([fauxToolCall("web_search", { query: "synthetic" })], { stopReason: "toolUse" }),
				async () => { await (user === a.sub ? first : second).wait(); return fauxAssistantMessage(`Brief for ${user}`); });
		},
	});
	const [one, two] = owners.map(user => runAs(user, () => runner.runJob(job.id)));
	try {
		await prepare.entered;
		await busy(a); await busy(b);
		prepare.release();
		await Promise.all([first.entered, second.entered]);
		for (const user of owners) assert.equal(runAs(user, () => jobStore.getJob(job.id)?.usage?.steps), 1);
		first.release();
		await assert.rejects(one!, /Late usage failure/);
		assert.equal(runAs(a, () => isJobLive(job.id)), false);
		assert.equal(await cut(a), a.sub);
		assert.ok(runAs(b, () => isJobLive(job.id)));
		await busy(b);
		second.release(); await two;
		await Promise.all(flushes);
		assert.equal(flushes.length, 2);
		for (const user of owners) {
			const record = runAs(user, () => jobStore.getJob(job.id)!);
			assert.equal(record.usage?.steps, 2);
			assert.equal(record.usage?.calls?.length, 2);
			assert.deepEqual(record.result, { brief: `Brief for ${user.sub}`, sources: [] });
			assert.equal(record.delivery?.status, "pending");
			assert.equal(await cut(user), user.sub, "parked delivery is not a live worker");
		}
	} finally {
		prepare.release(); first.release(); second.release(); delivery.resolve();
		await Promise.allSettled([one, two]);
	}
});

for (const kind of ["chat", "notes"] as const) test(`${kind}: same source ID keeps independent queued and chunk rows, cancellation, events and usage`, timeout, async () => {
	const chatId = sharedChat();
	const input = { filePath: "synthetic/shared.md", text: "First note\nSecond note" };
	if (kind === "chat") for (const user of owners) runAs(user, () => chatStore.saveMessages(chatId, [
		{ ...fauxAssistantMessage("First passage"), id: "one" }, { ...fauxAssistantMessage("Second passage"), id: "two" },
	]));
	const prepare = gate(), first = gate(), second = gate();
	const pipeline = createExtractionPipeline({ ...stores, claimWorkspaceUse, prepareStages: prepare.wait, getChunkTokens: () => 1,
		engineFor: role => engine(async () => {
			if (role === "auditor") return fauxAssistantMessage([fauxToolCall("submit_review", { links: [] })], { stopReason: "toolUse" });
			await (scopedUserTag() === a.sub ? first : second).wait();
			return fauxAssistantMessage([fauxToolCall("submit_findings", { propositions: [], chains: [] })], { stopReason: "toolUse" });
		}),
	});
	const activity: string[] = [];
	const off = runAs(b, () => subscribe(event => { if (event.type === "activity-changed") activity.push(scopedUserTag()!); }));
	const jobs = owners.map(user => runAs(user, async () => {
		if (kind === "notes") return pipeline.importNotes(input);
		const start = await pipeline.startExtraction(chatId);
		assert.equal(start.status, "started");
		return start.done;
	}));
	try {
		await prepare.entered;
		const queued = owners.map(user => {
			const rows = runAs(user, extractionStatuses);
			assert.equal(rows.length, 1);
			assert.equal(rows[0]!.kind, kind);
			assert.equal(rows[0]!.phase, "queued");
			assert.equal("owner" in rows[0]!, false);
			return rows[0]!;
		});
		const id = queued[0]!.chatId;
		if (kind === "chat") assert.equal(id, chatId);
		else assert.match(id, /^src_[a-f0-9]{12}$/);
		assert.equal(queued[1]!.chatId, id);
		assert.notEqual(queued[0]!.controller, queued[1]!.controller);
		await busy(a); await busy(b);
		prepare.release();
		await Promise.all([first.entered, second.entered]);
		for (const [index, user] of owners.entries()) {
			const [row] = runAs(user, extractionStatuses);
			assert.equal(row?.chatId, id);
			assert.deepEqual(row?.part, { i: 1, n: 2 });
			assert.equal(row?.controller, queued[index]!.controller);
			assert.equal(row?.startedAt, queued[index]!.startedAt);
			await busy(user);
		}
		activity.length = 0;
		assert.equal(runAs(a, () => abortExtraction(id)), true);
		assert.equal(queued[0]!.controller.signal.aborted, true);
		assert.equal(queued[1]!.controller.signal.aborted, false);
		first.release();
		if (kind === "notes") await assert.rejects(jobs[0]!, { outcome: "aborted" });
		else await jobs[0];
		assert.deepEqual(runAs(a, extractionStatuses), []);
		assert.equal(runAs(a, () => abortExtraction(id)), false);
		assert.equal(activity.length, 0, "the other owner's view receives no cancellation or cleanup");
		assert.equal(await cut(a), a.sub);
		await busy(b);
		assert.equal(runAs(b, extractionStatuses)[0]?.phase, "extracting");
		second.release(); await jobs[1];
		assert.ok(activity.includes(b.sub));
		for (const [index, user] of owners.entries()) {
			const ledger = runAs(user, () => kind === "chat" ? chatStore.getChat(chatId)?.extractions : graphStore.readSources().find(source => source.id === id)?.extractions);
			assert.equal(ledger?.length, user === a ? 1 : 2);
			assert.equal(ledger![0]!.startedAt, queued[index]!.startedAt);
			assert.equal(ledger![0]!.stages.extractor.steps.length, user === a ? 0 : 1);
			assert.equal(ledger![0]!.stages.auditor.steps.length, user === a ? 0 : 1);
			assert.deepEqual(runAs(user, extractionStatuses), []);
			assert.equal(runAs(user, () => isChatExtractionRunning(chatId)), false);
			assert.equal(await cut(user), user.sub);
		}
	} finally {
		off(); prepare.release(); first.release(); second.release();
		await Promise.allSettled(jobs);
	}
});

test("preflight rejections and refused admission leave neither source exclusion nor a workspace claim", timeout, async () => {
	const id = runAs(a, () => {
		const chat = chatStore.createChat("Failures");
		chatStore.saveMessages(chat.id, [{ ...fauxAssistantMessage("Teaching passage"), id: "lesson" }]);
		return chat.id;
	});
	const preparation = gate();
	const pipeline = createExtractionPipeline({ ...stores, claimWorkspaceUse, prepareStages: async () => {
		await preparation.wait(); throw new Error("Catalog failed");
	} });
	await runAs(a, () => withArchiveCut(async () => {
		await assert.rejects(pipeline.startExtraction(id), { status: 423, code: "workspace_busy" });
		assert.equal(isChatExtractionRunning(id), false);
	}));
	const chat = runAs(a, () => pipeline.startExtraction(id));
	const notes = runAs(a, () => pipeline.importNotes({ filePath: "failed.md", text: "Never admitted" }));
	await preparation.entered;
	await busy(a);
	preparation.release();
	await Promise.all([assert.rejects(chat, /Catalog failed/), assert.rejects(notes, { outcome: "failed" })]);
	assert.deepEqual(runAs(a, extractionStatuses), []);
	assert.equal(runAs(a, () => isChatExtractionRunning(id)), false);
	assert.equal(await cut(a), a.sub);
});

test("listener setup failure and rejected side preflight leave the workspace available", timeout, async () => {
	const id = sharedChat(), ready = gate();
	runAs(a, () => {
		const agent = createTeacherAgent(undefined, { engine: engine(), tools: {} });
		agent.subscribe = () => { throw new Error("Cannot attach listener"); };
		assert.throws(() => runPiTurn({ agent, onFinish: () => assert.fail("Not launched") }), /Cannot attach listener/);
	});
	assert.equal(await cut(a), a.sub);
	const service = createSideChatService({ chatStore, instructions: () => "Clarify", engineFor: async () => {
		await ready.wait();
		throw new Error("Engine unavailable");
	} });
	const ask = runAs(a, () => service.ask(id, { threadId: "missing", text: "Why?", quotes: [] }));
	await ready.entered;
	await busy(a);
	ready.release();
	await assert.rejects(ask, /Engine unavailable/);
	assert.deepEqual(runAs(a, () => service.list(id)), { threads: [], answering: {} });
	assert.equal(await cut(a), a.sub);
});

test("same-ID turns settle in the launching workspace even when notified from the other scope", timeout, async () => {
	const id = sharedChat();
	const turns = await Promise.all(owners.map(user => runAs(user, async () => {
		assert.ok(saveKey("OPENAI_API_KEY", "sk-synthetic-archive-test-only").ok);
		chatStore.saveSettings(id, { model: { provider: "openai", id: "gpt-5" } });
		const loop = gate();
		let notify!: () => void | Promise<void>;
		const response = await handleChatInput(id, { type: "text", text: user.sub }, options => {
			const agent = createTeacherAgent(undefined, { ...options, engine: engine(), tools: {} });
			agent.subscribe = listener => {
				notify = () => {
					const reply = fauxAssistantMessage(`Reply for ${user.sub}`);
					agent.state.messages.push(reply);
					return listener({ type: "agent_end", messages: [reply] }, new AbortController().signal);
				};
				return () => {};
			};
			agent.continue = loop.wait;
			return agent;
		});
		assert.equal(response.status, 200);
		await loop.entered;
		return { notify, loop };
	})));
	try {
		await busy(a); await busy(b);
		await runAs(b, turns[0]!.notify);
		assert.equal(runAs(a, () => isTurnRunning(id)), false);
		assert.equal(runAs(b, () => isTurnRunning(id)), true);
		await runAs(a, turns[1]!.notify);
		for (const user of owners) {
			const messages = runAs(user, () => chatStore.getChat(id)!.messages);
			assert.equal(messages.length, 2);
			assert.deepEqual(messages[1]!.content, [{ type: "text", text: `Reply for ${user.sub}` }]);
			assert.equal(runAs(user, () => runningTurn(id)), undefined);
		}
	} finally {
		for (const turn of turns) turn.loop.release();
		await drain();
	}
	for (const user of owners) assert.equal(await cut(user), user.sub);
});
