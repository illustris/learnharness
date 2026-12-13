import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { runAs } from "../src/core/user-context.ts";
import type { PluginBackgroundResult } from "../src/core/plugin-workers.ts";

const root = mkdtempSync(join(tmpdir(), "lh-archive-plugin-work-"));
process.env.LH_DATA_DIR = join(root, "data");
process.env.LH_AUTH_FILE = join(root, "auth.json");
writeFileSync(process.env.LH_AUTH_FILE, "{}");
process.env.LH_OIDC_ISSUER = "https://issuer.invalid";
process.env.LH_OIDC_CLIENT_ID = "learnharness";
after(() => rmSync(root, { recursive: true, force: true }));

// Config captures data and auth paths at module load; static imports would bypass this fixture.
const { dataRoot } = await import("../config.ts");
const { claimWorkspaceUse, withArchiveCut, withWorkspaceUse } = await import("../src/core/workspace-use.ts");
const { ArchiveError } = await import("../src/store/learning-archives/records.ts");
const { assertArchivePlugins, getPluginHost } = await import("../src/server/plugins.ts");
const { registerPluginWorkerActivity } = await import("../src/server/plugin-worker-activity.ts");
const { createPluginAgentService } = await import("../src/agent/plugin-agents.ts");
const { createPluginWorkerService } = await import("../src/agent/plugin-workers.ts");
const { createPluginAgentRecordStore } = await import("../src/store/plugin-agent-records.ts");
const { createPluginTaskRecordStore } = await import("../src/store/plugin-task-records.ts");
const { createPluginBackgroundTool } = await import("../src/server/plugin-background-tools.ts");
const { jobStore } = await import("../src/store/jobs.ts");
const { registerJobAbort, unregisterJobAbort, isJobLive } = await import("../src/agent/subagents/aborts.ts");
const model = { provider: "offline", id: "fake" };
const busy = { status: 409, code: "workspace_busy" };
const pluginBusy = (error: unknown) => error instanceof ArchiveError && error.status === 409 && error.code === "workspace_busy";
const cut = () => withArchiveCut(async () => { assertArchivePlugins(); return dataRoot(); });

test("cold inspection only blocks writes to enabled core data, without starting a host", () => runAs({ sub: "cold" }, () => {
	const home = dataRoot();
	assertArchivePlugins(new Set(["flashcards"]));
	assert.equal(existsSync(home), false);
	mkdirSync(home, { recursive: true });
	writeFileSync(join(home, "plugins-state.json"), JSON.stringify({ version: 1, enabled: { flashcards: true, "drawing-pad": false } }));
	assert.throws(() => assertArchivePlugins(new Set(["flashcards"])), pluginBusy);
	assertArchivePlugins();
	assertArchivePlugins(new Set(["drawing-pad"]));
	assert.equal(existsSync(join(home, "plugins")), false);
	assert.equal(existsSync(join(home, "core-plugin-data")), false);
}));

test("live plugin task evidence belongs to one owner and disappears on retirement", async () => runAs({ sub: "activity" }, async () => {
	const controller = new AbortController();
	const publish = registerPluginWorkerActivity({ pluginId: "example", pluginName: "Example", signal: controller.signal, cancel() { assert.fail("inspection cancelled a task"); } });
	try {
		publish({ id: "task", definitionId: "work", status: "running", createdAt: "now", updatedAt: "now", model });
		assert.throws(() => assertArchivePlugins(new Set()), pluginBusy);
		assert.equal(await runAs({ sub: "other" }, cut), join(root, "data", "users", "other"));
	} finally { controller.abort(); }
	assert.equal(await cut(), dataRoot());
}));

test("active community backend and detached Off cleanup both block archives", async () => runAs({ sub: "community" }, async () => {
	const pkg = join(dataRoot(), "plugins", "example", "dist");
	mkdirSync(pkg, { recursive: true });
	writeFileSync(join(pkg, "manifest.json"), JSON.stringify({ apiVersion: 1, id: "example", name: "Example", version: "1.0.0", minAppVersion: "0.4.1", backend: "backend.cjs" }));
	writeFileSync(join(pkg, "backend.cjs"), `exports.activate = ctx => {
		ctx.handle('retire', gate => { ctx.cleanup(async () => {
			await gate;
			require('node:fs').writeFileSync(require('node:path').join(ctx.dataDirectory, 'closed'), 'yes');
		}); });
	};`);
	const host = await getPluginHost();
	const gate = Promise.withResolvers<void>();
	try {
		await host.setCommunityEnabled(true);
		await host.setEnabled("example", true);
		await host.call("example", "retire", gate.promise);
		assert.throws(() => assertArchivePlugins(), pluginBusy);
		assert.throws(() => assertArchivePlugins(new Set()), pluginBusy);
		await host.setCommunityEnabled(false, { background: true });
		await assert.rejects(cut(), busy);
		gate.resolve();
		await host.setCommunityEnabled(false);
		assert.equal(await cut(), dataRoot());
		assert.ok(existsSync(join(dataRoot(), "plugins", "example", "data", "closed")));
	} finally { gate.resolve(); await host.dispose(); }
}));

test("agent acceptance owns its writer beyond the caller, including engine failure", async () => runAs({ sub: "agent" }, async () => {
	const gate = Promise.withResolvers<void>();
	const store = createPluginAgentRecordStore(join(dataRoot(), "agents"));
	const agents = createPluginAgentService({ store, claimWorkspaceUse, async engineFor() { await gate.promise; throw new Error("offline"); } });
	try {
		agents.register({ id: "helper", instructions: "Test", model });
		const { id } = agents.create("helper");
		await withArchiveCut(async () => {
			await assert.rejects(agents.send(id, "Start", { requestId: "one" }), { status: 423, code: "workspace_busy" });
			assert.deepEqual(store.get(id)?.acceptedInputs, []);
		});
		await withWorkspaceUse(() => agents.send(id, "Start", { requestId: "one" }));
		await assert.rejects(cut(), busy);
		assert.equal(store.get(id)?.status, "running");
		gate.resolve();
		await setImmediate();
		assert.equal(await cut(), dataRoot());
		assert.equal(store.get(id)?.error, "offline");
	} finally { gate.resolve(); await agents.dispose(); }
}));

function worker() {
	const faux = createFauxCore({});
	faux.setResponses([fauxAssistantMessage([fauxToolCall("submit_result", { result: false })], { stopReason: "toolUse" })]);
	const store = createPluginTaskRecordStore(join(dataRoot(), "tasks"));
	const workers = createPluginWorkerService({ store, claimWorkspaceUse, engineFor: () => ({ model: faux.getModel(), streamFn: faux.streamSimple }) });
	workers.register({ id: "work", instructions: "Submit a result", resultSchema: Type.Boolean() });
	return { store, workers };
}

test("a worker owns the cut from queued acceptance through native checkpoints after success", async () => runAs({ sub: "worker" }, async () => {
	const { store, workers } = worker();
	const start = () => workers.start("work", { requestId: "one", input: {}, model, prompt: "Test", purpose: "background" });
	try {
		await withArchiveCut(async () => {
			assert.throws(start, { status: 423, code: "workspace_busy" });
			assert.deepEqual(store.list(), []);
		});
		const task = start();
		const queued = assert.rejects(cut(), busy);
		const outcome = await workers.wait(task.id);
		const checkpoint = assert.rejects(cut(), busy);
		await Promise.all([queued, checkpoint]);
		assert.equal(outcome.status, "succeeded");
		await setImmediate();
		assert.equal(await cut(), dataRoot());
		assert.ok(store.get(task.id)?.messages.some(m => m.role === "toolResult" && !m.isError));
	} finally { await workers.dispose(); }
}));

test("a deferred formatter blocks after generic success through the final job write, not parked delivery", async () => runAs({ sub: "formatter" }, async () => {
	const { workers } = worker();
	const formatting = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
	const delivered = Promise.withResolvers<void>(), parked = Promise.withResolvers<void>();
	const tool = createPluginBackgroundTool({
		pluginId: "example", context: { agent: "teacher", chatId: "chat" }, workers, jobStore,
		signal: new AbortController().signal, isActive: () => true,
		registerAbort: registerJobAbort, unregisterAbort: unregisterJobAbort,
		async deliver() { delivered.resolve(); await parked.promise; },
		definition: {
			name: "compute", description: "Compute", label: "Compute", parameters: Type.Object({}), workerId: "work",
			prepare: input => ({ input, model, prompt: "Test" }),
			async format() { formatting.resolve(); await finish.promise; return { text: "Final presentation" }; },
		},
	});
	try {
		await tool.execute("call", {});
		await formatting.promise;
		await setImmediate(); // Let the detached worker close its own writer.
		const job = jobStore.findJobByToolCallId("chat", "call")!;
		assert.equal(job.status, "done");
		assert.equal((job.result as PluginBackgroundResult).outcome.status, "succeeded");
		await assert.rejects(cut(), busy);
		assert.equal(isJobLive(job.id), true);
		assert.equal(await runAs({ sub: "other" }, cut), join(root, "data", "users", "other"));
		finish.resolve();
		await delivered.promise;
		await setImmediate();
		assert.equal(await cut(), dataRoot());
		assert.equal(isJobLive(job.id), false);
		assert.equal((jobStore.getJob(job.id)?.result as PluginBackgroundResult).text, "Final presentation");
	} finally { finish.resolve(); parked.resolve(); await workers.dispose(); }
}));

test("failed acceptance releases both injected claims without launching work", async () => runAs({ sub: "rejected" }, async () => {
	const engineFor = (): never => assert.fail("a rejected input cannot start inference");
	const store = createPluginAgentRecordStore(join(dataRoot(), "agents"));
	const agents = createPluginAgentService({ store, claimWorkspaceUse, engineFor });
	const tasks = createPluginTaskRecordStore(join(dataRoot(), "tasks"));
	const workers = createPluginWorkerService({ store: tasks, claimWorkspaceUse, engineFor });
	try {
		agents.register({ id: "helper", model, instructions: "Test" });
		const { id } = agents.create("helper");
		workers.register({ id: "work", instructions: "Test", resultSchema: Type.Boolean() });
		store.save = tasks.save = () => { throw new Error("storage offline"); };
		await assert.rejects(agents.send(id, "Start", { requestId: "one" }), /storage offline/);
		assert.throws(() => workers.start("work", { requestId: "one", input: {}, model, prompt: "Test", purpose: "background" }), /storage offline/);
		assert.equal(await cut(), dataRoot());
		assert.deepEqual(store.get(id)?.acceptedInputs, []);
		assert.deepEqual(tasks.list(), []);
	} finally { await agents.dispose(); await workers.dispose(); }
}));
