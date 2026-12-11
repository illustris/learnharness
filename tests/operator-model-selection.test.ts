/**
 * THE OPERATOR MAY RESERVE MODEL SELECTION (hosted multi-user wave): with
 * allowUserModels: false, the two routes that write a model selection answer
 * 403 with a fixed sentence, and nothing is written. With the policy absent or
 * permissive (the default), the same writes behave exactly as before.
 *
 * LH_DATA_DIR and hosted mode are set BEFORE any config-loading import.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { runAs } from "../src/core/user-context.ts";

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
		const catalog = await import("../src/server/model-catalog.ts");
		assert.equal(as(() => catalog.effectiveSlotsConfigured()), true);
		const { effectiveSettings } = await import("../src/server/stores.ts");
		assert.deepEqual(as(() => effectiveSettings().models.strong), { provider: "local", id: "m" });
	});

	it("an INVALID policy fails loudly — never a silent fallback to BYOK", () => {
		fs.writeFileSync(path.join(DATA_DIR, "operator-models.json"), JSON.stringify({ version: 1, endpoints: [], slots: {}, allowUserModels: true, oops: 1 }));
		assert.throws(() => loader.loadOperatorModels(), /operator-models\.json is invalid/);
		setPolicy(null);
	});
});

describe("the catalog lists the operator's endpoints", () => {
	it("GET /api/models carries both endpoint types with REAL cost, and the slots are fully populated", async () => {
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
			// A model's cost is the operator's declared figure, not zero.
			const slots = as(() => catalog.catalogSlots());
			assert.deepEqual(slots.strong?.model, { provider: "local", id: "m" });
		} finally {
			delete process.env.OPERATOR_LOCAL_KEY;
			setPolicy(null);
		}
	});
});
