/**
 * PER-USER PROVIDER KEYS (hosted multi-user wave) — the BYOK isolation seam.
 *
 * In one process, user A's saved key must never serve user B's turn. Three
 * layers are pinned here:
 *   1. the store: a saved key never enters the shared process.env;
 *   2. the auth context: it resolves from the user's own file, and only there;
 *   3. THE WIRE: a stream through user A's collection carries A's key, and
 *      user B's stream never even reaches the endpoint unconfigured.
 *
 * LH_DATA_DIR and hosted mode are set BEFORE any config-loading import.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { runAs } from "../src/core/user-context.ts";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createProvider, envApiKeyAuth, type MutableModels } from "@earendil-works/pi-ai";

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "lh-hosted-keys-"));
process.env.LH_DATA_DIR = DATA_DIR;
process.env.LH_AUTH_FILE = path.join(DATA_DIR, "auth.json");
delete process.env.LH_DESKTOP_SERVER;
delete process.env.LH_DESKTOP_API_SECRET;
delete process.env.LH_IGNORE_ENV_KEYS;
process.env.LH_OIDC_ISSUER = "http://idp.example/realms/lh";
process.env.LH_OIDC_CLIENT_ID = "learnharness";

const U1 = { sub: "u1" };
/** A realistic (validator-accepted) key for u1. */
const U1_KEY = "sk-u1-aaaaaaaaaaaaaaaaaaaa";
const U2 = { sub: "u2" };
const as = <T>(user: typeof U1, fn: () => T): T => runAs(user, fn);

let keys: typeof import("../src/server/keys.ts");
let userKeys: typeof import("../src/server/user-keys.ts");
let models: typeof import("../src/agent/models.ts");

/** A local OpenAI-compatible endpoint that records the Authorization header. */
let endpoint: Server;
let baseUrl = "";
const seenAuth: (string | undefined)[] = [];
const sse = [
	"data: {\"id\":\"x\",\"object\":\"chat.completion.chunk\",\"created\":0,\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"},\"finish_reason\":null}]}\n\n",
	"data: {\"id\":\"x\",\"object\":\"chat.completion.chunk\",\"created\":0,\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
	"data: [DONE]\n\n",
].join("");

before(async () => {
	endpoint = createServer((req: IncomingMessage, res: ServerResponse) => {
		seenAuth.push(req.headers.authorization);
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(sse);
	});
	const listening = Promise.withResolvers<void>();
	endpoint.listen(0, "127.0.0.1", listening.resolve);
	await listening.promise;
	const address = endpoint.address();
	if (!address || typeof address === "string") throw new Error("no address");
	baseUrl = `http://127.0.0.1:${address.port}/v1`;
	await import("../src/server/stores.ts"); // composition root: wires user-keys
	keys = await import("../src/server/keys.ts");
	userKeys = await import("../src/server/user-keys.ts");
	models = await import("../src/agent/models.ts");
});
after(() => new Promise<void>((resolve) => { endpoint.close(() => { fs.rmSync(DATA_DIR, { recursive: true, force: true }); resolve(); }); }));

/** A save that MUST succeed: a rejected paste would otherwise make every later
 *  "undefined" read look like isolation. */
function assertSaved(result: { ok: true } | { ok: false; error: string }): void {
	assert.equal(result.ok, true, result.ok ? "" : result.error);
}

/** Register an OpenAI-compatible provider through pi-ai's OWN primitives
 *  (createProvider + envApiKeyAuth — the same path litellm.ts uses), so the
 *  test exercises pi-ai's real key resolution rather than a hand-built
 *  lookalike. Its key comes from KEY_VAR via the collection's auth context. */
function registerProbeProvider(collection: MutableModels, KEY_VAR: string): void {
	collection.setProvider(createProvider({
		id: "probe",
		name: "Probe",
		baseUrl,
		auth: { apiKey: envApiKeyAuth("Probe key", [KEY_VAR]) },
		models: [{ id: "m", name: "m", api: "openai-completions", provider: "probe", baseUrl, input: ["text"], reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000, maxTokens: 100 }],
		api: openAICompletionsApi(),
	}));
}

describe("the store: user keys never enter the shared environment", () => {
	it("saving a key as u1 leaves process.env untouched", () => {
		const KEY = "OPENAI_API_KEY";
		delete process.env[KEY];
		assertSaved(as(U1, () => keys.saveKey(KEY, U1_KEY)));
		assert.equal(process.env[KEY], undefined, "the shared environment must not receive a user's key");
		assert.equal(as(U1, () => keys.keyValue(KEY)), "sk-u1-aaaaaaaaaaaaaaaaaaaa");
		assert.equal(as(U2, () => keys.keyValue(KEY)), undefined, "u2 does not see u1's key");
	});
});

describe("the auth context", () => {
	it("resolves from the user's own file, and only from it — never from process.env", async () => {
		const KEY = "ANTHROPIC_API_KEY";
		delete process.env[KEY];
		assertSaved(as(U2, () => keys.saveKey(KEY, "sk-ant-u2-bbbbbbbbbbbbbbbbbb")));
		assert.equal(await userKeys.userKeyValue("u1", KEY), undefined);
		assert.equal(await userKeys.userKeyValue("u2", KEY), "sk-ant-u2-bbbbbbbbbbbbbbbbbb");
		// Even when the operator's environment carries the same name, a user's
		// context must not pick it up: that key is not theirs.
		process.env[KEY] = "OPERATOR-SECRET";
		try {
			assert.equal(await userKeys.userAuthContext("u1").env(KEY), undefined, "no key of u1's own -> undefined, not the operator's");
			assert.equal(await userKeys.userAuthContext("u2").env(KEY), "sk-ant-u2-bbbbbbbbbbbbbbbbbb", "the user's own key wins for them");
		} finally {
			delete process.env[KEY];
		}
	});

	it("a key saved mid-session is visible to the user's very next resolution", async () => {
		const KEY = "GEMINI_API_KEY";
		assertSaved(as(U1, () => keys.saveKey(KEY, "gm-first-cccccccccccccccc")));
		assert.equal(await userKeys.userAuthContext("u1").env(KEY), "gm-first-cccccccccccccccc");
		assertSaved(as(U1, () => keys.saveKey(KEY, "gm-second-dddddddddddddddd")));
		assert.equal(await userKeys.userAuthContext("u1").env(KEY), "gm-second-dddddddddddddddd");
	});
});

describe("piModels(): one collection per user", () => {
	it("two users get different collections; the same user gets the same one back", () => {
		const c1 = as(U1, () => models.piModels());
		const c2 = as(U2, () => models.piModels());
		assert.notEqual(c1, c2);
		assert.equal(as(U1, () => models.piModels()), c1, "memoized per user");
	});
});

describe("THE WIRE", () => {
	it("u1's stream carries u1's key; u2's never reaches the endpoint", async () => {
		const KEY = "OPENAI_API_KEY";
		assertSaved(as(U1, () => keys.saveKey(KEY, U1_KEY)));
		const c1 = as(U1, () => models.piModels());
		const c2 = as(U2, () => models.piModels());
		registerProbeProvider(c1, KEY);
		registerProbeProvider(c2, KEY);
		const model = (c: MutableModels) => {
			const found = c.getModel("probe", "m");
			assert.ok(found, "the probe provider is registered on this user's collection");
			return found;
		};

		seenAuth.length = 0;
		await as(U1, async () => {
			const stream = c1.streamSimple(model(c1), { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }, {});
			for await (const event of stream) assert.notEqual(event.type, "error", "u1's configured stream must not error");
		});
		assert.deepEqual(seenAuth, [`Bearer ${U1_KEY}`], "u1's turn authenticates as u1 — and only u1");

		seenAuth.length = 0;
		await as(U2, async () => {
			const stream = c2.streamSimple(model(c2), { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }, {});
			for await (const event of stream) if (event.type === "error") return;
		});
		assert.deepEqual(seenAuth, [], "u2 has no key: nothing is sent, so nothing can leak");
	});
});
