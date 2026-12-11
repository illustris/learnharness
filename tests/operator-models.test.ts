/**
 * THE OPERATOR MODEL POLICY (hosted multi-user wave) — the pure schema and the
 * slot composition. An invalid document must fail LOUDLY (never fall back to
 * BYOK); a valid one gives every user working slots, while a user's own pick
 * still wins.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	applyOperatorModels,
	OPERATOR_MODELS_VERSION,
	operatorEnvNames,
	parseOperatorModels,
	type OperatorModels,
	type OperatorModel,
} from "../src/core/operator-models.ts";
import type { EffectiveSlot } from "../src/core/settings-resolution.ts";

const model = (id: string, extra: Partial<Omit<OperatorModel, "id">> = {}): OperatorModel => ({ id, ...extra });

/** A valid policy with one endpoint of each type. */
function validPolicy(): unknown {
	return {
		version: OPERATOR_MODELS_VERSION,
		endpoints: [
			{ id: "proxy", label: "Team LiteLLM", type: "litellm", baseUrl: "https://llm.example.com", apiKeyEnv: "OPERATOR_LITELLM_KEY" },
			{ id: "local", label: "Local vLLM", type: "openai-compatible", baseUrl: "http://10.0.0.5:8000", apiKeyEnv: "OPERATOR_LOCAL_KEY",
				models: [model("qwen3-32b", { reasoning: true, vision: false, contextWindow: 32768, maxTokens: 4096, cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 } }), model("qwen3-vl", { vision: true })] },
		],
		slots: { strong: { endpoint: "proxy", id: "claude-sonnet-4", thinkingLevel: "high" }, cheap: { endpoint: "local", id: "qwen3-32b" }, vision: { endpoint: "local", id: "qwen3-vl" } },
	};
}

describe("parseOperatorModels", () => {
	it("accepts a valid document and defaults allowUserModels to true", () => {
		const policy = parseOperatorModels(validPolicy());
		assert.equal(policy.allowUserModels, true, "owner decision: users keep model choice unless told otherwise");
		assert.equal(policy.endpoints.length, 2);
		assert.deepEqual(policy.slots.strong, { endpoint: "proxy", id: "claude-sonnet-4", thinkingLevel: "high" });
	});

	it("honors an explicit allowUserModels: false", () => {
		assert.equal(parseOperatorModels({ ...validPolicy() as object, allowUserModels: false }).allowUserModels, false);
	});

	it("rejects unknown keys, a wrong version, and malformed ids — with a readable message", () => {
		const cases: [string, unknown][] = [
			["unknown top-level key", { ...validPolicy() as object, extra: 1 }],
			["wrong version", { ...validPolicy() as object, version: 2 }],
			["endpoint id not identifier-safe", { ...validPolicy() as object, endpoints: [{ id: "Bad Id", label: "x", type: "litellm", baseUrl: "https://a.b", apiKeyEnv: "K" }] }],
			["apiKeyEnv must be a NAME, not a secret", { ...validPolicy() as object, endpoints: [{ id: "proxy", label: "x", type: "litellm", baseUrl: "https://a.b", apiKeyEnv: "sk-live-123" }] }],
			["openai-compatible without models", { ...validPolicy() as object, endpoints: [{ id: "local", label: "x", type: "openai-compatible", baseUrl: "http://a.b", apiKeyEnv: "K", models: [] }] }],
			["cost negative", { ...validPolicy() as object, endpoints: [{ id: "local", label: "x", type: "openai-compatible", baseUrl: "http://a.b", apiKeyEnv: "K", models: [{ id: "m", cost: { input: -1, output: 0, cacheRead: 0, cacheWrite: 0 } }] }] }],
		];
		for (const [label, document] of cases) {
			assert.throws(() => parseOperatorModels(document), /operator-models\.json is invalid/, label);
		}
	});

	it("refuses a slot that points at an undefined endpoint, an undeclared model, or a bogus thinking level", () => {
		const base = validPolicy() as Record<string, unknown>;
		assert.throws(() => parseOperatorModels({ ...base, slots: { ...base.slots as object, strong: { endpoint: "nope", id: "x" } } }), /slots\.strong\.endpoint "nope"/);
		assert.throws(() => parseOperatorModels({ ...base, slots: { ...base.slots as object, cheap: { endpoint: "local", id: "not-declared" } } }), /slots\.cheap\.id "not-declared"/);
		assert.throws(() => parseOperatorModels({ ...base, slots: { ...base.slots as object, cheap: { endpoint: "local", id: "qwen3-32b", thinkingLevel: "ultra" } } }), /thinkingLevel "ultra"/);
	});

	it("a litellm slot MAY name a model the policy does not declare (the proxy discovers it)", () => {
		const policy = parseOperatorModels(validPolicy());
		assert.equal(policy.slots.strong.id, "claude-sonnet-4");
	});

	it("duplicate endpoint ids are refused", () => {
		const base = validPolicy() as { endpoints: unknown[] };
		const dup = parseOperatorModels(validPolicy()).endpoints[0]!;
		assert.throws(() => parseOperatorModels({ ...validPolicy() as object, endpoints: [...base.endpoints, { ...dup }] }), /endpoint ids must be unique/);
	});

	it("operatorEnvNames lists exactly the key names the policy reads", () => {
		assert.deepEqual(operatorEnvNames(parseOperatorModels(validPolicy())).sort(), ["OPERATOR_LITELLM_KEY", "OPERATOR_LOCAL_KEY"]);
	});

	it("refuses an endpoint id that would shadow a built-in provider", () => {
		const base = validPolicy() as Record<string, unknown>;
		const shadowing = { ...base, endpoints: [{ id: "openai", label: "x", type: "litellm", baseUrl: "https://a.b", apiKeyEnv: "OPERATOR_X" }] };
		// pi-ai's builtins are passed by the loader; here, supply the ids explicitly.
		assert.throws(() => parseOperatorModels(shadowing, ["openai", "anthropic"]), /endpoint id "openai" is reserved/);
		// An app-registered id is refused even without the builtin list.
		assert.throws(() => parseOperatorModels({ ...base, endpoints: [{ id: "custom", label: "x", type: "litellm", baseUrl: "https://a.b", apiKeyEnv: "OPERATOR_X" }] }), /endpoint id "custom" is reserved/);
		assert.throws(() => parseOperatorModels({ ...base, endpoints: [{ ...shadowing.endpoints[0], id: "antigravity" }] }), /endpoint id "antigravity" is reserved/);
	});

	it("refuses an apiKeyEnv that is a name a USER can set — their auth.json must never supply the operator's key", () => {
		const base = validPolicy() as { endpoints: unknown[] };
		// Keep BOTH endpoints (the slots reference them); only the first one's key name is the problem.
		const endpoints = [...base.endpoints];
		endpoints[0] = { ...(endpoints[0] as object), apiKeyEnv: "OPENAI_API_KEY" };
		const doc = { ...validPolicy() as object, endpoints };
		assert.throws(() => parseOperatorModels(doc, [], ["OPENAI_API_KEY"]), /apiKeyEnv "OPENAI_API_KEY" is a user key name/);
		// Without the user-name catalog the same document is fine: the rule is the loader's to supply.
		assert.doesNotThrow(() => parseOperatorModels(doc, []));
	});
});

describe("applyOperatorModels", () => {
	const empty: Record<"strong" | "cheap" | "vision", EffectiveSlot | null> = { strong: null, cheap: null, vision: null };
	const policy = parseOperatorModels(validPolicy());

	it("with no policy it is the identity — the single-user behavior, unchanged", () => {
		const user: typeof empty = { strong: { provider: "openai", id: "gpt" }, cheap: null, vision: null };
		assert.equal(applyOperatorModels(user, undefined, null), user, "the SAME object, not a copy");
	});

	it("an untouched user gets the operator's slots for all three", () => {
		const result = applyOperatorModels(empty, undefined, policy);
		assert.deepEqual(result.strong, { provider: "proxy", id: "claude-sonnet-4", thinkingLevel: "high" });
		assert.deepEqual(result.cheap, { provider: "local", id: "qwen3-32b" });
		assert.deepEqual(result.vision, { provider: "local", id: "qwen3-vl" });
	});

	it("a slot the USER set wins; the others still come from the operator", () => {
		const mine: EffectiveSlot = { provider: "anthropic", id: "claude-opus-4" };
		const record = { strong: { model: { provider: "anthropic", id: "claude-opus-4" } } };
		const result = applyOperatorModels({ ...empty, strong: mine }, record, policy);
		assert.equal(result.strong, mine, "the user's own pick is untouched");
		assert.deepEqual(result.cheap, { provider: "local", id: "qwen3-32b" }, "the unset slots are still filled");
	});

	it("an operator slot leaves an unset thinking level unset (the engine's default order applies)", () => {
		const cheap = applyOperatorModels(empty, undefined, policy).cheap;
		assert.ok(cheap, "the cheap slot is filled by the operator");
		assert.equal("thinkingLevel" in cheap, false);
	});
});
