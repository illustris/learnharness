/**
 * OpenAI-compatible provider construction (hosted multi-user wave): moved
 * from src/server/custom-provider.ts into the AGENT layer so operator-defined
 * endpoints (registered inside piModels' collection build, which is agent
 * code) can reuse the exact same mapping. src/server/custom-provider.ts
 * re-exports these, so every existing importer is unchanged.
 *
 * Two callers, one mapping:
 *   • the user's custom endpoint (provider id "custom", zero cost, a key
 *     resolved at publication) — unchanged behavior;
 *   • an OPERATOR endpoint (its own provider id, real per-model cost, the key
 *     read from the operator's environment by NAME through each user's auth
 *     context — never passed as a value).
 */

import { createProvider, envApiKeyAuth, type Api, type Model, type Provider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { CUSTOM_MODEL_DEFAULT_CONTEXT_WINDOW, CUSTOM_MODEL_DEFAULT_MAX_TOKENS, type CustomModel, type CustomModelOverride } from "../core/settings.ts";
import { CUSTOM_PROVIDER } from "../core/auth-keys.ts";

/** Placeholder bearer for keyless endpoints (the OpenAI client needs *a* key). */
export const KEYLESS_PLACEHOLDER = "not-needed";

/** How a built provider identifies itself and what its models cost. */
export interface OpenAiCompatibleProviderOptions {
	/** The pi-ai provider id and display name. Default: the user's custom endpoint. */
	providerId?: string;
	label?: string;
	/** Real cost per model id (pi's unit: per-million USD). Absent = the
	 *  custom endpoint's historical zero. */
	cost?: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>;
}

/** Map a discovered model to a pi-ai entry: image→input, reasoning→thinking
 *  levels, context/maxTokens→limits. Resolution ladder (owner, 2026-10-27):
 *  the user's pin wins, then the endpoint's own metadata, then the compiled
 *  default — a local server that says nothing (or says 8k) can be corrected.
 *  baseUrl is stamped per-model. */
export function toPiModel(
	model: CustomModel,
	baseUrl: string,
	overrides: Record<string, CustomModelOverride>,
	options: OpenAiCompatibleProviderOptions = {},
): Model<Api> {
	const pin = overrides[model.id];
	return {
		id: model.id,
		name: model.id,
		api: "openai-completions",
		provider: options.providerId ?? CUSTOM_PROVIDER.id,
		baseUrl,
		// Pin wins; else detected from the endpoint's metadata (see
		// detectReasoning). true makes pi-ai offer the standard levels and send
		// reasoning_effort on the wire; no thinkingLevelMap → the default
		// off/minimal/low/medium/high set.
		reasoning: pin?.reasoning ?? Boolean(model.reasoning),
		input: model.image ? ["text", "image"] : ["text"],
		cost: options.cost?.[model.id] ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: pin?.context ?? model.context ?? CUSTOM_MODEL_DEFAULT_CONTEXT_WINDOW,
		maxTokens: pin?.maxTokens ?? model.maxTokens ?? CUSTOM_MODEL_DEFAULT_MAX_TOKENS,
		type: "chat",
	};
}

/** Build an OpenAI-compatible provider from parts. baseUrl must be normalized.
 *  Either `apiKey` (the user's custom endpoint: a key resolved at publication,
 *  absent = explicit keyless) or `apiKeyEnv` (an operator endpoint: the NAME of
 *  an environment variable, resolved per request through the auth context). */
export function buildOpenAiCompatibleProvider(input: {
	baseUrl: string;
	models: readonly CustomModel[];
	/** User pins by model id (see CustomModelOverride) — absent = none. */
	overrides?: Record<string, CustomModelOverride>;
	apiKey?: string;
	/** Operator endpoints only: never together with `apiKey`. */
	apiKeyEnv?: string;
	options?: OpenAiCompatibleProviderOptions;
}): Provider<Api> {
	const overrides = input.overrides ?? {};
	const options = input.options ?? {};
	const providerId = options.providerId ?? CUSTOM_PROVIDER.id;
	const label = options.label ?? CUSTOM_PROVIDER.label;
	const auth = input.apiKeyEnv
		? { apiKey: envApiKeyAuth(`${label} API key`, [input.apiKeyEnv]) }
		: { apiKey: {
				name: `${label} API key`,
				resolve: async () => ({ auth: { apiKey: input.apiKey ?? KEYLESS_PLACEHOLDER }, source: input.apiKey ? CUSTOM_PROVIDER.envVar : "keyless" }),
			} };
	return createProvider<Api>({
		id: providerId,
		name: label,
		baseUrl: input.baseUrl,
		auth,
		models: input.models.map((m) => toPiModel(m, input.baseUrl, overrides, options)),
		api: openAICompletionsApi(),
	});
}
