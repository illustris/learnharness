/**
 * Hosted selection policy: fixed slots, selectable shared models and BYOK.
 * Discovery and inference use a loopback server, never an external account.
 *
 * LH_DATA_DIR and hosted mode are set BEFORE any config-loading import.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { runAs } from "../src/core/user-context.ts";
import type { ModelCatalogResponse } from "../src/core/contracts/models.ts";

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "lh-managed-models-"));
process.env.LH_DATA_DIR = DATA_DIR;
process.env.LH_AUTH_FILE = path.join(DATA_DIR, "auth.json");
delete process.env.LH_DESKTOP_SERVER;
delete process.env.LH_DESKTOP_API_SECRET;
process.env.LH_OIDC_ISSUER = "http://idp.example/realms/lh";
process.env.LH_OIDC_CLIENT_ID = "learnharness";

const USER = { sub: "u1" };
const as = <T>(fn: () => T): T => runAs(USER, fn);

/** Write (or remove) the operator policy. */
function setPolicy(allowUserModels: boolean | null): void {
	const file = path.join(DATA_DIR, "operator-models.json");
	if (allowUserModels === null) { fs.rmSync(file, { force: true }); return; }
	fs.writeFileSync(file, JSON.stringify({
		version: 1,
		endpoints: [{ id: "local", label: "Local", type: "openai-compatible", baseUrl: "http://10.0.0.5:8000", apiKeyEnv: "OPERATOR_LOCAL_KEY", models: [{ id: "m" }] }],
		slots: { strong: { endpoint: "local", id: "m" }, cheap: { endpoint: "local", id: "m" }, vision: { endpoint: "local", id: "m" } },
		allowUserModels,
	}));
}

let sectionRoute: typeof import("../app/api/settings/[section]/route.ts");
let chatRoute: typeof import("../app/api/chats/[id]/settings/route.ts");
let loader: typeof import("../src/server/operator-models.ts");
let chats: typeof import("../src/store/chats.ts");
let keys: typeof import("../src/server/keys.ts");
let chatId = "";

before(async () => {
	// The routes are withUser-wrapped and this test runs them in HOSTED mode with no
	// Next request context: supply the identity the proxy would have verified.
	const { setRequestUserForTests } = await import("../src/server/request-user.ts");
	setRequestUserForTests(USER);
	sectionRoute = await import("../app/api/settings/[section]/route.ts");
	chatRoute = await import("../app/api/chats/[id]/settings/route.ts");
	loader = await import("../src/server/operator-models.ts");
	chats = await import("../src/store/chats.ts");
	keys = await import("../src/server/keys.ts");
	chatId = as(() => chats.chatStore.createChat("managed-models")).id;
});
after(() => {
	void import("../src/server/request-user.ts").then(({ setRequestUserForTests }) => setRequestUserForTests(undefined));
	fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

const putSection = (section: string, body: unknown) =>
	as(() => sectionRoute.PUT(new Request(`http://localhost:3000/api/settings/${section}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), { params: Promise.resolve({ section }) }));
const putChat = (body: unknown) =>
	as(() => chatRoute.PUT(new Request(`http://localhost:3000/api/chats/${chatId}/settings`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), { params: Promise.resolve({ id: chatId }) }));

describe("allowUserModels: false", () => {
	it("PUT /api/settings/models is 403 with the administrator's sentence, and writes nothing", async () => {
		setPolicy(false);
		const response = await putSection("models", { strong: { model: { provider: "openai", id: "gpt-x" } } });
		assert.equal(response.status, 403);
		assert.deepEqual(await response.json(), { error: "Model selection is managed by your administrator." });
		assert.equal(fs.existsSync(path.join(DATA_DIR, "users", "u1", "settings.json")), false, "no models section was persisted");
	});

	it("PUT /api/chats/:id/settings is 403 too — per-session picks are model selection", async () => {
		setPolicy(false);
		const response = await putChat({ model: { provider: "openai", id: "gpt-x" } });
		assert.equal(response.status, 403);
		assert.deepEqual(await response.json(), { error: "Model selection is managed by your administrator." });
	});

	it("OTHER sections are unaffected — the operator reserves models, not preferences", async () => {
		setPolicy(false);
		const response = await putSection("dictation", { language: "en" });
		assert.equal(response.status, 200, "a non-model section still saves");
	});
});

describe("allowUserModels: true (the default) or no policy", () => {
	it("a permissive policy leaves model writes to the ordinary validation (a bad model is a 400, never a 403)", async () => {
		setPolicy(true);
		const response = await putSection("models", { strong: { model: { provider: "no-such-provider", id: "x" } } });
		assert.notEqual(response.status, 403);
		assert.equal(response.status, 400, "rejected by the catalog gate, as before");
	});

	it("with NO policy file the route behaves exactly as before", async () => {
		setPolicy(null);
		const response = await putSection("models", { strong: { model: { provider: "no-such-provider", id: "x" } } });
		assert.equal(response.status, 400);
		assert.equal(loader.loadOperatorModels(), null, "hosted BYOK: no policy to apply");
	});
});

describe("the effective slots follow the policy", () => {
	it("an untouched user is fully configured from the operator's slots, so the setup CTA never appears", async () => {
		setPolicy(true);
		const { firstComposerModel } = await import("../src/server/model-catalog.ts");
		const { slotsConfigured } = await import("../src/core/settings.ts");
		const { effectiveSettings, inferenceSettings } = await import("../src/server/stores.ts");
		const { record } = as(() => inferenceSettings());
		assert.equal(slotsConfigured(record?.models), true);
		assert.deepEqual(as(() => firstComposerModel(record?.models)).model, { provider: "local", id: "m" });
		assert.deepEqual(as(() => effectiveSettings().models.strong), { provider: "local", id: "m", thinkingLevel: undefined });
	});

	it("an INVALID policy fails loudly — never a silent fallback to BYOK", () => {
		fs.writeFileSync(path.join(DATA_DIR, "operator-models.json"), JSON.stringify({ version: 1, endpoints: [], slots: {}, allowUserModels: true, oops: 1 }));
		assert.throws(() => loader.loadOperatorModels(), /operator-models\.json is invalid/);
		setPolicy(null);
	});
});

describe("the catalog lists the operator's endpoints", () => {
	it("reports whether the operator has supplied the shared endpoint key", async () => {
		process.env.OPERATOR_LOCAL_KEY = "operator-secret-value";
		try {
			setPolicy(true);
			const catalog = await import("../src/server/model-catalog.ts");
			const providers = as(() => catalog.catalogProviders());
			const row = providers.find((p) => p.id === "local");
			assert.ok(row, "the operator endpoint has a provider row");
			assert.equal(row.keyPresent, true, "the operator's key is present");
			assert.equal(row.envVar, "", "no Keys-page editor for an operator key");
			assert.equal(as(() => keys.providerKeyPresent("local")), true);
			// …and honestly ABSENT when the operator has not exported the key.
			delete process.env.OPERATOR_LOCAL_KEY;
			assert.equal(as(() => keys.providerKeyPresent("local")), false, "a misconfigured endpoint is not reported as ready");
			process.env.OPERATOR_LOCAL_KEY = "operator-secret-value";
			const slots = as(() => catalog.catalogSlots());
			assert.deepEqual(slots.strong?.model, { provider: "local", id: "m" });
		} finally {
			delete process.env.OPERATOR_LOCAL_KEY;
			setPolicy(null);
		}
	});
});

it("resolves cold turns, side questions and both extraction stages from the fixed slots, not dormant pins", async (t) => {
	// Static imports would capture the default data directory before this isolated hosted fixture is configured.
	const { effectiveConversationSpec, handleChatInput, runningTurn, sideChats, extraction, stores, catalogRolePins, refreshOperatorCatalog } = await import("../src/server/index.ts");
	const { piEngineForSpec, piModels } = await import("../src/agent/models.ts");
	const { GET } = await import("../app/api/models/route.ts");
	const { POST } = await import("../app/api/chats/route.ts");
	const policyFile = path.join(DATA_DIR, "operator-models.json");
	const calls: string[] = [];
	const seenKeys: (string | undefined)[] = [];
	const proxy = createServer(async (req, res) => {
		seenKeys.push(req.headers.authorization);
		if (req.url === "/v1/model/info") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: ["tutor", "worker", "extra"].map((model_name) => ({
				model_name, model_info: { mode: "chat", supports_reasoning: true, supports_vision: true },
			})) }));
			return;
		}
		if (req.url !== "/v1/chat/completions") { res.writeHead(404).end(); return; }
		let data = "";
		for await (const part of req) data += part;
		const { model, tools } = JSON.parse(data) as { model: string; tools?: { function: { name: string } }[] };
		calls.push(model);
		const tool = tools?.find(({ function: fn }) => fn.name === "submit_findings" || fn.name === "submit_review")?.function.name;
		const args = tool === "submit_findings" ? { propositions: [], chains: [] } : { links: [] };
		const delta = tool ? { tool_calls: [{ index: 0, id: "call1", type: "function", function: { name: tool, arguments: JSON.stringify(args) } }] } : { content: "An explanation of continuity." };
		res.writeHead(200, { "content-type": "text/event-stream" });
		for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: tool ? "tool_calls" : "stop" }]) {
			res.write(`data: ${JSON.stringify({ id: "test", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, ...choice }] })}\n\n`);
		}
		res.end("data: [DONE]\n\n");
	});
	proxy.listen(0, "127.0.0.1");
	await once(proxy, "listening");
	t.after(() => {
		proxy.close();
		delete process.env.OPERATOR_FIXTURE_KEY;
		setPolicy(null);
	});
	const address = proxy.address();
	assert.ok(address && typeof address !== "string");
	process.env.OPERATOR_FIXTURE_KEY = "synthetic-operator-key";
	const endpoint = { id: "team", type: "litellm", label: "Team", baseUrl: `http://127.0.0.1:${address.port}`, apiKeyEnv: "OPERATOR_FIXTURE_KEY" };
	const slots = { strong: { endpoint: "team", id: "tutor", thinkingLevel: "low" }, cheap: { endpoint: "team", id: "worker" }, vision: { endpoint: "team", id: "tutor" } };
	const fixed = { version: 1, slots, endpoints: [endpoint], allowUserModels: false };
	const personal = { model: { provider: "openai", id: "gpt-5" }, thinkingLevel: "high" as const };
	const other = { model: { provider: "team", id: "extra" } };
	const dormant = { version: 1, models: { strong: personal, cheap: personal }, agent: { models: { sideQuestion: personal, extractor: personal, auditor: personal } } };
	await as(async () => {
		stores.settingsStore.writeSettings(dormant);
		stores.chatStore.saveSettings(chatId, personal);
		assert.ok(keys.saveKey("OPENAI_API_KEY", "sk-synthetic-personal-key").ok);
		const before = piModels();
		fs.writeFileSync(policyFile, JSON.stringify(fixed));
		assert.deepEqual(effectiveConversationSpec(personal), { provider: "team", id: "tutor", thinkingLevel: "low" });
		const ack = await handleChatInput(chatId, { type: "text", text: "Explain continuity." });
		if (ack.status !== 200) assert.fail(await ack.text());
		const turn = runningTurn(chatId);
		if (turn) await new Response(turn.subscribe()).text();
		assert.deepEqual(calls, ["tutor"]);
		const explanation = stores.chatStore.getChat(chatId)?.messages.find((m) => m.role === "assistant");
		assert.ok(explanation);
		const response = await sideChats.ask(chatId, { anchor: { messageId: explanation.id, partId: `${explanation.id}-t0`, blockIndex: 0, blockText: "An explanation" }, text: "Why?", quotes: [] });
		assert.equal(response.status, 200);
		await response.text();
		assert.deepEqual(calls, ["tutor", "tutor"]);
		const run = await extraction.startExtraction(chatId);
		assert.equal(run.status, "started");
		await run.done;
		assert.deepEqual(calls, ["tutor", "tutor", "worker", "worker"]);
		assert.equal(catalogRolePins().visualMaker?.model.id, "tutor");
		assert.equal(catalogRolePins().researcher?.model.id, "worker");
		assert.throws(() => piEngineForSpec(other.model), /managed by your administrator/);
		const locked = await (await GET()).json() as ModelCatalogResponse;
		assert.deepEqual(locked.models.map((m) => m.id), ["tutor", "worker"]);
		assert.equal((await putSection("agent", { models: { extractor: other } })).status, 403);
		assert.equal((await putSection("chat", other)).status, 403);
		assert.equal((await putSection("agent", { workerRequestConcurrency: 2 })).status, 200);
		assert.deepEqual(stores.settingsStore.readSettings()?.agent?.models, dormant.agent.models);
		const fresh = await (await POST(new Request("http://localhost/api/chats", { method: "POST" }))).json();
		assert.deepEqual(stores.chatStore.getChat(fresh.id)?.settings, locked.slots.strong);
		assert.deepEqual(stores.chatStore.getChat(chatId)?.settings, personal);
		assert.deepEqual(stores.settingsStore.readSettings()?.models, dormant.models);
		assert.notEqual(piModels(), before);

		const shared = { ...fixed, allowUserModels: "shared-only" };
		fs.writeFileSync(policyFile, JSON.stringify(shared));
		await Promise.all([refreshOperatorCatalog(), runAs({ sub: "second" }, () => refreshOperatorCatalog())]);
		assert.ok(runAs({ sub: "second" }, () => piModels().getModel("team", "extra")));
		const listing = await (await GET()).json() as ModelCatalogResponse;
		assert.deepEqual(listing.providers.map((p) => p.id), ["team"]);
		assert.deepEqual(listing.models.map((m) => m.id), ["extra", "tutor", "worker"]);
		assert.doesNotMatch(JSON.stringify(listing), /synthetic-operator-key|OPERATOR_FIXTURE_KEY/);
		assert.throws(() => piEngineForSpec(personal.model), /managed by your administrator/);
		assert.equal((await putChat(personal)).status, 403);
		assert.equal((await putSection("agent", { models: { researcher: personal } })).status, 403);
		assert.equal((await putSection("models", { vision: personal })).status, 403);
		assert.equal((await putChat({ model: { provider: "team", id: "not-advertised" } })).status, 403);
		assert.equal((await putSection("models", { strong: other, cheap: personal })).status, 200);
		assert.equal((await putSection("agent", { models: { researcher: other } })).status, 200);
		assert.equal(catalogRolePins().researcher?.model.id, "extra");
		assert.equal((await putChat(other)).status, 200);
		assert.equal(effectiveConversationSpec(other)?.id, "extra");
		fs.writeFileSync(policyFile, JSON.stringify({ ...shared, endpoints: [{ ...endpoint, models: [{ id: "worker" }, { id: "tutor" }, { id: "not-advertised" }] }] }));
		const narrowed = await (await GET()).json() as ModelCatalogResponse;
		assert.deepEqual(narrowed.models.map((m) => m.id), ["tutor", "worker"]);
		assert.equal(effectiveConversationSpec(other)?.id, "tutor");
		assert.equal(catalogRolePins().researcher?.model.id, "worker");
		assert.equal((await putChat(other)).status, 403);
		assert.ok(seenKeys.every((key) => key === "Bearer synthetic-operator-key"));
		setPolicy(null);
		assert.ok(piModels().getProvider("openai"));
		assert.equal(piModels().getProvider("team"), undefined);
	});
});
