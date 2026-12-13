import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
	createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall,
	type FauxResponseStep, type StreamFunction, type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { GraphNode } from "../src/core/contracts/graph.ts";
import type { ImportReview, NodeReview } from "../src/core/learning-archives.ts";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lh-archive-suggestions-"));
const originalEnv = process.env, originalFetch = globalThis.fetch;
const auth = path.join(scratch, "auth.json");
fs.writeFileSync(auth, "{}");
process.env = {
	NODE_ENV: "test", NODE_TEST_CONTEXT: originalEnv.NODE_TEST_CONTEXT, HOME: scratch,
	LH_DATA_DIR: scratch, LH_AUTH_FILE: auth, LH_BACKGROUND_CAPTURE: "all", LH_PROVIDER_EVENTS: "1",
	LH_OIDC_ISSUER: "https://idp.example.invalid", LH_OIDC_CLIENT_ID: "test",
};
let network = 0;
globalThis.fetch = async () => { network++; throw new Error("Unexpected network request"); };
after(() => {
	process.env = originalEnv;
	globalThis.fetch = originalFetch;
	fs.rmSync(scratch, { recursive: true, force: true });
	assert.equal(network, 0);
});

// Config and provider modules read the environment at import time. Install
// the isolated hosted roots and closed transport before loading the server.
const { archiveAuditor, suggestLinks } = await import("../src/server/learning-archives/suggest.ts");
const { runAs } = await import("../src/core/user-context.ts");
const { writeSettings } = await import("../src/store/settings.ts");
const { piModels } = await import("../src/agent/models.ts");
const { configureWebSubscriptionRuntime } = await import("../src/agent/subscription-runtime.ts");
const { configureWorkerRequestAdmission } = await import("../src/agent/worker-request-admission.ts");
const { ArchiveError } = await import("../src/store/learning-archives/records.ts");
const cancel = new AbortController().signal;
const model = { provider: "archive-fixture", id: "identity" };
const label = "archive-fixture:identity";

function script(steps: FauxResponseStep[]) {
	const faux = createFauxCore({});
	faux.setResponses(steps);
	const seen: { context: TranscriptContext; retention?: string; signal?: AbortSignal }[] = [];
	const stream: StreamFunction = (m, context, options) => {
		seen.push({ context, retention: options?.cacheRetention, signal: options?.signal });
		return faux.streamSimple(m, context, options);
	};
	piModels().setProvider(createProvider({
		id: model.provider, models: [{ ...faux.getModel(), ...model }], api: { stream, streamSimple: stream },
		auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: {} }) } },
	}));
	writeSettings({ version: 1, agent: { models: { auditor: { model } } }, models: {
		cheap: { model: { provider: "unavailable", id: "not-the-auditor" }, cacheRetention: "short" },
	} });
	return seen;
}

function submit(links: { id: string; linkTo: string }[]) {
	return fauxAssistantMessage([fauxToolCall("submit_review", { links })], { stopReason: "toolUse" });
}

function incoming(id: string, statement: string): NodeReview {
	return { id, targetId: id, name: "incoming", statement, suggestions: [] };
}
function destination(id: string, statement: string, aliases: string[] = []): GraphNode {
	return { id, name: "existing", statement, aliases, createdAt: "private-date",
		provenance: [{ chatId: "private-session", messageId: "private-message" }] };
}
const local = [destination("private-destination", "Water freezes", ["ice crystals", "private-alias"])];
function review(nodes: NodeReview[] = [incoming("private-incoming", "ice")]): ImportReview {
	return {
		previewId: "private-preview", mode: "merge", canRestore: false, canApply: true,
		counts: {}, warnings: ["private-warning"], omissions: [], dependencies: [], auditor: archiveAuditor(),
		nodes, destinations: local, sessions: [], prompts: [{ id: "private-prompt", text: "private-content", enabled: true }],
	};
}

test("preview names the scoped destination auditor without a connection probe; payment rechecks the model and credentials", async () => {
	assert.throws(() => archiveAuditor(), /No user scope/);
	await runAs({ sub: "keys" }, async () => {
		assert.equal(archiveAuditor(), undefined);
		await assert.rejects(suggestLinks(review(), local, 0, cancel), { code: "auditor_unavailable" });
		writeSettings({ version: 1, models: { cheap: { model: { provider: "openai", id: "gpt-5" } } } });
		const preview = review();
		assert.equal(preview.auditor, "openai:gpt-5");
		assert.equal(runAs({ sub: "other" }, archiveAuditor), undefined);
		await assert.rejects(suggestLinks(preview, local, 0, cancel), { code: "provider_key_missing" });
		const seen = script([]);
		await assert.rejects(suggestLinks(preview, local, 0, cancel), { code: "preview_stale" });
		writeSettings({ version: 1, graph: { enabled: false }, models: { cheap: { model } } });
		assert.equal(archiveAuditor(), undefined);
		await assert.rejects(suggestLinks(review(), local, 0, cancel), { code: "auditor_unavailable" });
		assert.equal(seen.length, 0);
	});
});

test("locked operator policy supersedes the personal auditor, even before its key is configured", () => runAs({ sub: "managed" }, async () => {
	const seen = script([]);
	const pin = { endpoint: "managed-fixture", id: "locked" };
	const file = path.join(scratch, "operator-models.json");
	fs.writeFileSync(file, JSON.stringify({
		version: 1, allowUserModels: false, slots: { strong: pin, cheap: pin, vision: pin },
		endpoints: [{ id: pin.endpoint, type: "openai-compatible", label: "Managed", baseUrl: "https://models.example.invalid",
			apiKeyEnv: "ARCHIVE_TEST_OPERATOR_KEY", models: [{ id: pin.id }] }],
	}));
	try {
		assert.equal(archiveAuditor(), "managed-fixture:locked");
		await assert.rejects(suggestLinks(review(), local, 0, cancel), { code: "provider_key_missing" });
		assert.equal(seen.length, 0);
	} finally { fs.unlinkSync(file); }
}));

test("only unresolved rows enter ten-row pages; the model gets opaque labels, five ranked candidates and matched aliases only", () => runAs({ sub: "pages" }, async () => {
	const seen = script([submit([{ id: "p1", linkTo: "c1" }]), submit([])]);
	const destinations = [...local, ...Array.from({ length: 6 }, (_, i) => destination(`private-${i}`, `ice cream flavor ${i} topping syrup`))];
	const preview = review([
		{ ...incoming("linked", "private-linked ice"), targetId: local[0]!.id },
		{ ...incoming("exact", "private-exact ice"), suggestions: [local[0]!.id] },
		...Array.from({ length: 11 }, (_, i) => incoming(`private-${i}-source`, `ice sample${i}`)),
	]);
	const before = structuredClone({ preview, destinations });
	const result = await suggestLinks(preview, destinations, 0, cancel);
	assert.equal(result.hasMore, true);
	assert.equal(result.model, label);
	assert.ok(result.usage && typeof result.usage === "object" && "outputTokens" in result.usage);
	assert.ok(typeof result.usage.outputTokens === "number" && result.usage.outputTokens > 0);
	assert.deepEqual(result.links, [{ id: "private-0-source", linkTo: "private-destination" }]);
	assert.equal(seen[0]!.retention, "short");
	const { messages } = seen[0]!.context;
	const system = messages.find(m => m.role === "system");
	assert.deepEqual(system?.toolsAdded?.map(t => t.name), ["submit_review"]);
	const wire = JSON.stringify(messages);
	assert.doesNotMatch(wire, /private-|sessions|sample10/);
	assert.match(wire, /ice crystals/);
	assert.match(wire, /sample9/);
	assert.match(wire, /flavor 3/);
	assert.doesNotMatch(wire, /flavor [45]/);
	const last = await suggestLinks(preview, destinations, 1, cancel);
	assert.equal(last.hasMore, false);
	assert.deepEqual(last.links, []);
	assert.match(JSON.stringify(seen[1]!.context), /sample10/);
	assert.doesNotMatch(JSON.stringify(seen[1]!.context), /sample9/);
	assert.deepEqual({ preview, destinations }, before);
	assert.equal(seen.length, 2);
	assert.deepEqual(fs.readdirSync(scratch, { recursive: true }).filter(file => /background-captures|provider-events|extractions|nodes\.jsonl/.test(String(file))), []);
}));

test("unoffered, cross-finding and invented pairs are ignored, duplicates collapsed, conflicting verdicts suppressed", () => runAs({ sub: "pairs" }, async () => {
	const seen = script([submit([
		{ id: "p1", linkTo: "c1" }, { id: "p1", linkTo: "c1" },
		{ id: "p2", linkTo: "c2" }, { id: "p2", linkTo: "c3" }, { id: "p2", linkTo: "c2" },
		{ id: "p3", linkTo: "c1" }, { id: "p3", linkTo: "c999" }, { id: "p3", linkTo: "actual-id" },
		{ id: "p99", linkTo: "c4" }, { id: "source3", linkTo: "c4" }, { id: "p4", linkTo: "c4" },
	])]);
	const preview = review([incoming("source1", "ice"), incoming("source2", "quantum"), incoming("source3", "mango"), incoming("source4", "unrelated-nohit")]);
	const destinations = [...local, destination("a", "quantum mechanics"), destination("b", "quantum states"), destination("actual-id", "mango fruit")];
	const result = await suggestLinks(preview, destinations, 0, cancel);
	assert.deepEqual(result.links, [{ id: "source1", linkTo: "private-destination" }]);
	assert.doesNotMatch(JSON.stringify(seen[0]!.context), /unrelated-nohit/);
}));

test("parallel submit calls cannot override an earlier conflicting suggestion", () => runAs({ sub: "parallel" }, async () => {
	script([fauxAssistantMessage([
		fauxToolCall("submit_review", { links: [{ id: "p1", linkTo: "c1" }] }, { id: "first" }),
		fauxToolCall("submit_review", { links: [{ id: "p1", linkTo: "c2" }] }, { id: "second" }),
	], { stopReason: "toolUse" })]);
	const preview = review();
	const result = await suggestLinks(preview, [...local, destination("second", "ice formation")], 0, cancel);
	assert.deepEqual(result.links, []);
}));

test("no-match, resolved and out-of-range pages cost nothing; invalid requests and pre-cancellation never dispatch", () => runAs({ sub: "skip" }, async () => {
	const seen = script([]);
	const preview = review([...Array.from({ length: 10 }, (_, i) => incoming(`source${i}`, "mango")), incoming("last", "ice")]);
	assert.deepEqual(await suggestLinks(preview, local, 0, cancel), { links: [], model: label, usage: null, hasMore: true });
	assert.equal((await suggestLinks(preview, local, 2, cancel)).hasMore, false);
	assert.equal((await suggestLinks(review([incoming(local[0]!.id, "ice")]), local, 0, cancel)).usage, null);
	assert.equal((await suggestLinks(review(), [], 0, cancel)).usage, null);
	for (const page of [-1, 1.5, Infinity]) await assert.rejects(suggestLinks(preview, local, page, cancel), { status: 400 });
	await assert.rejects(suggestLinks({ ...preview, mode: "restore" }, local, 1, cancel), { status: 400 });
	await assert.rejects(suggestLinks(preview, local, 1, AbortSignal.abort()), { code: "suggestions_cancelled" });
	assert.equal(seen.length, 0);
}));

test("one turn only; invalid submissions and provider failures leave manual review untouched and redact diagnostics", () => runAs({ sub: "failure" }, async () => {
	const seen = script([
		fauxAssistantMessage([fauxToolCall("submit_review", { notLinks: [] })], { stopReason: "toolUse" }),
		async () => { throw new Error("private-provider-error /private-file"); },
	]);
	const preview = review(), before = structuredClone(preview);
	for (let i = 1; i <= 2; i++) {
		await assert.rejects(suggestLinks(preview, local, 0, cancel), error => {
			assert.ok(error instanceof ArchiveError);
			assert.equal(error.status, 502);
			assert.doesNotMatch(error.message, /private-/);
			return true;
		});
		assert.equal(seen.length, i);
		assert.deepEqual(preview, before);
	}
}));

test("shared worker admission bounds paid work and cancellation reaches both queued and running requests", { timeout: 5_000 }, () => runAs({ sub: "gate" }, async () => {
	const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
	const seen = script([async () => { entered.resolve(); await release.promise; return submit([]); }, submit([])]);
	configureWorkerRequestAdmission(() => 1);
	const first = new AbortController(), second = new AbortController();
	const preview = review();
	const active = suggestLinks(preview, local, 0, first.signal);
	try {
		await entered.promise;
		const queued = suggestLinks(preview, local, 0, second.signal);
		await setImmediate();
		second.abort();
		await assert.rejects(queued, { code: "suggestions_cancelled" });
		assert.equal(seen.length, 1);
		first.abort();
		await assert.rejects(active, { code: "suggestions_cancelled" });
		assert.equal(seen[0]!.signal?.aborted, true);
		assert.deepEqual((await suggestLinks(preview, local, 0, cancel)).links, []);
	} finally {
		first.abort(); second.abort(); release.resolve();
		await Promise.allSettled([active]);
		configureWorkerRequestAdmission(() => 8);
	}
}));

test("subscription consent is required before a lease, and only paid attempts prepare the catalog", () => runAs({ sub: "consent" }, async () => {
	const operations: string[] = [];
	configureWebSubscriptionRuntime(async <T>(_channel: string, op: string) => {
		operations.push(op);
		return {
			epoch: 1, authorityRevision: 1, revision: 1, accountId: "fixture", models: [{ id: "gpt-5", name: "Fixture" }],
			status: { available: true, allowBackgroundUse: false, activeId: "fixture", accounts: [{ id: "fixture", connected: true, planEnabled: true }] },
		} as T;
	});
	writeSettings({ version: 1, models: { cheap: { model: { provider: "chatgpt", id: "gpt-5" } } } });
	const preview = review();
	assert.equal(preview.auditor, "chatgpt:gpt-5");
	await suggestLinks(preview, [], 0, cancel);
	assert.deepEqual(operations, []);
	await assert.rejects(suggestLinks(preview, local, 0, cancel), { code: "background_disabled" });
	assert.deepEqual(operations, ["models"]);
}));
