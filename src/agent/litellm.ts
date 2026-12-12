import { createProvider, envApiKeyAuth, type Model, type Models, type Provider, type RefreshModelsContext } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

/**
 * LiteLLM proxy as a model provider. pi-ai ships no LiteLLM provider and
 * pins every builtin provider's base URL, so the app registers this one
 * itself (piModels in ./models.ts). Configuration is env-only:
 *
 *   LITELLM_BASE_URL  proxy address, e.g. https://litellm.example.com
 *                     (a trailing /v1 is optional)
 *   LITELLM_API_KEY   proxy key — also settable in Settings → Keys
 *
 * The catalog is the proxy's own GET /v1/model/info: every chat model the
 * key can reach, with the context limits and per-token prices configured
 * in LiteLLM, so the cost meter reports what the proxy charges. All models
 * go through /v1/chat/completions; LiteLLM translates to each backend.
 */

export const LITELLM_PROVIDER_ID = "litellm";

/** How long a fetched catalog is trusted before the next refresh refetches. */
const CATALOG_TTL_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 15_000;
/** Fallbacks for models whose LiteLLM entry carries no limits. */
const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOKENS = 32_000;

/** LiteLLM modes that serve /chat/completions. Entries without a mode are
 *  custom deployments LiteLLM has no metadata for; they are chat models in
 *  practice, and embedding/rerank/etc. entries always carry their mode. */
const CHAT_MODES = new Set(["chat", "responses"]);

/** The configured proxy's OpenAI-compatible base (".../v1"), or undefined
 *  when LITELLM_BASE_URL is unset — the provider is then not registered. */
export function liteLLMBaseUrl(env: Record<string, string | undefined> = process.env): string | undefined {
	const raw = env.LITELLM_BASE_URL?.trim();
	if (!raw) return undefined;
	const base = raw.replace(/\/+$/, "");
	return base.endsWith("/v1") ? base : `${base}/v1`;
}

/** The subset of a LiteLLM /model/info entry this module reads. */
export interface LiteLLMModelInfo {
	model_name: string;
	model_info?: {
		mode?: string | null;
		input_cost_per_token?: number | null;
		output_cost_per_token?: number | null;
		cache_read_input_token_cost?: number | null;
		cache_creation_input_token_cost?: number | null;
		max_input_tokens?: number | null;
		max_output_tokens?: number | null;
		max_tokens?: number | null;
		supports_reasoning?: boolean | null;
		supports_vision?: boolean | null;
	} | null;
}

const perMillion = (perToken: number | null | undefined) => (typeof perToken === "number" && Number.isFinite(perToken) ? Number((perToken * 1_000_000).toPrecision(12)) : 0);
const positive = (n: number | null | undefined) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined);

/** Project /model/info entries to pi chat models (pure). The first entry
 *  per model_name wins — LiteLLM lists one entry per deployment. */
export function liteLLMModels(entries: readonly LiteLLMModelInfo[], baseUrl: string): Model<"openai-completions">[] {
	const seen = new Set<string>();
	const models: Model<"openai-completions">[] = [];
	for (const entry of entries) {
		const id = entry.model_name;
		const info = entry.model_info ?? {};
		if (!id || seen.has(id)) continue;
		if (info.mode && !CHAT_MODES.has(info.mode)) continue;
		seen.add(id);
		const contextWindow = positive(info.max_input_tokens) ?? positive(info.max_tokens) ?? DEFAULT_CONTEXT_WINDOW;
		const reasoning = info.supports_reasoning === true;
		models.push({
			id,
			name: id,
			api: "openai-completions",
			provider: LITELLM_PROVIDER_ID,
			baseUrl,
			reasoning,
			input: info.supports_vision === true ? ["text", "image"] : ["text"],
			cost: {
				input: perMillion(info.input_cost_per_token),
				output: perMillion(info.output_cost_per_token),
				cacheRead: perMillion(info.cache_read_input_token_cost),
				cacheWrite: perMillion(info.cache_creation_input_token_cost),
			},
			contextWindow,
			maxTokens: Math.min(positive(info.max_output_tokens) ?? DEFAULT_MAX_TOKENS, contextWindow),
			// Lowest common denominator across LiteLLM backends: no `store`,
			// system (not developer) role, max_tokens. reasoning_effort is
			// sent only to reasoning models; LiteLLM maps it per backend.
			compat: {
				supportsStore: false,
				supportsDeveloperRole: false,
				maxTokensField: "max_tokens",
				supportsReasoningEffort: reasoning,
				supportsUsageInStreaming: true,
			},
		});
	}
	return models;
}

async function fetchLiteLLMModels(context: RefreshModelsContext): Promise<Model<"openai-completions">[]> {
	const baseUrl = context.baseUrl ?? liteLLMBaseUrl();
	if (!baseUrl) return [];
	const key = context.credential?.type === "api_key" ? context.credential.key : undefined;
	const response = await fetch(`${baseUrl}/model/info`, {
		headers: { accept: "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
		signal: AbortSignal.any([context.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
	});
	if (!response.ok) throw new Error(`LiteLLM ${baseUrl}/model/info answered ${response.status}`);
	const body = (await response.json()) as { data?: LiteLLMModelInfo[] };
	return liteLLMModels(body.data ?? [], baseUrl);
}

/** Everything an operator-defined LiteLLM endpoint needs. The id becomes the
 *  pi-ai provider id; the KEY is named, never passed — it is resolved from
 *  the calling user's auth context (the operator's environment). */
export interface LiteLLMProviderSpec {
	id: string;
	label: string;
	baseUrl: string;
	apiKeyEnv: string;
	/** Narrow the proxy's catalog, never synthesize a model the key can't see. */
	allowedIds?: ReadonlySet<string>;
}

/** Normalize a LiteLLM base URL: a trailing /v1 is optional. */
export function normalizeLiteLLMBaseUrl(raw: string): string {
	const base = raw.trim().replace(/\/+$/, "");
	return base.endsWith("/v1") ? base : `${base}/v1`;
}

/** Build a LiteLLM (or any /model/info-speaking) provider. Its catalog starts
 *  empty and fills on refreshLiteLLMModels. */
export function createLiteLLMProvider(spec: LiteLLMProviderSpec): Provider {
	const baseUrl = normalizeLiteLLMBaseUrl(spec.baseUrl);
	return createProvider({
		id: spec.id,
		name: spec.label,
		baseUrl,
		auth: { apiKey: envApiKeyAuth(`${spec.label} API key`, [spec.apiKeyEnv]) },
		models: [],
		// Models are stamped with THIS endpoint's provider id (pi-ai routes a
		// request by model.provider), so the fetch is bound to the spec.
		fetchModels: async (context) => {
			const models = await fetchLiteLLMModels(context);
			return models.filter((model) => !spec.allowedIds || spec.allowedIds.has(model.id))
				.map((model) => ({ ...model, provider: spec.id }));
		},
		api: openAICompletionsApi(),
	});
}

/** The env-configured proxy (LITELLM_BASE_URL), or undefined when unset. */
export function liteLLMProvider(): Provider | undefined {
	const baseUrl = liteLLMBaseUrl();
	if (!baseUrl) return undefined;
	return createLiteLLMProvider({ id: LITELLM_PROVIDER_ID, label: "LiteLLM", baseUrl, apiKeyEnv: "LITELLM_API_KEY" });
}

// The provider owns the mutable catalog. Share in-flight refreshes only when
// the callers actually share that provider (not just its string id).
interface RefreshState { fetchedAt: number; inflight?: Promise<void> }
const refreshStates = new WeakMap<Provider, RefreshState>();

/** Refetch a LiteLLM-speaking endpoint's catalog when it is older than
 *  CATALOG_TTL_MS (or empty). Concurrent callers share one request; a failed
 *  fetch keeps the previous catalog and is retried on the next call.
 *  `providerId` defaults to the env-configured proxy, so the existing caller
 *  is unchanged; an operator endpoint passes its own id. */
export function refreshLiteLLMModels(models: Models, providerId: string = LITELLM_PROVIDER_ID): Promise<void> {
	const provider = models.getProvider(providerId);
	if (!provider) return Promise.resolve();
	let state = refreshStates.get(provider);
	if (!state) refreshStates.set(provider, (state = { fetchedAt: 0 }));
	if (Date.now() - state.fetchedAt < CATALOG_TTL_MS && models.getModels(providerId).length > 0) return Promise.resolve();
	state.inflight ??= models
		.refresh({ providers: [providerId] })
		.then((result) => {
			const error = result.errors.get(providerId);
			if (error) console.warn(`[${providerId}] catalog refresh failed: ${error.message}`);
			else if (models.getModels(providerId).length > 0) state.fetchedAt = Date.now();
		})
		.finally(() => {
			state.inflight = undefined;
		});
	return state.inflight;
}
