import {
	clampThinkingLevel,
	createModels,
	getSupportedThinkingLevels,
	type Api,
	type AuthContext,
	type CacheRetention,
	type Model,
	type Models,
	type MutableModels,
	type Provider,
	type SimpleStreamOptions,
	type StreamFunction,
} from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { lazyApi, lazyStream } from "@earendil-works/pi-ai/api/lazy";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { type ModelRole } from "../../config.ts";
import { DEFAULT_THINKING_ORDER } from "../core/settings.ts";
import packageMetadata from "../../package.json" with { type: "json" };
import { capturePreparedBackgroundPayload } from "./background-capture.ts";
import { chatGPTModel } from "./chatgpt-bridge.ts";
import { chatGPTStream } from "./chatgpt-stream.ts";
import type { ChatGPTDispatchLifecycle } from "./chatgpt-request-cycle.ts";
import { createClaudeCodeProvider } from "./claude-code/provider.ts";
import { streamClaudeCode } from "./claude-code/stream.ts";
import { antigravityModel } from "./antigravity/catalog.ts";
import { ANTIGRAVITY_PROVIDER } from "./antigravity/constants.ts";
import { rejectAntigravityStream } from "./antigravity/provider.ts";
import { nativeSubscriptionId, nativeSubscriptionModel } from "./subscription-bridge.ts";
import { nativeSubscriptionStream } from "./subscription-stream.ts";
import { createLiteLLMProvider, liteLLMProvider, refreshLiteLLMModels } from "./litellm.ts";
import { buildOpenAiCompatibleProvider } from "./openai-compatible.ts";
import { normalizeBaseUrl } from "../core/settings.ts";
import { operatorAllowsModel, MODEL_SELECTION_MANAGED, type OperatorModels } from "../core/operator-models.ts";

/** App identity is immutable and shared by Models and every native Agent.
 * Agent's default Pi attribution otherwise overrides the Models identity. */
export const APP_IDENTITY = Object.freeze({
	userAgent: Object.freeze({ custom: `learnharness/${packageMetadata.version}` }),
	attribution: Object.freeze({ name: packageMetadata.name, url: packageMetadata.homepage }),
});

/**
 * The one engine factory every agent's model comes from (the pi-ai swap,
 * docs/archive/pi-engine-swap.md). BYOK ALL THE WAY DOWN (owner, 2026-09-22):
 * there are no factory pins — every engine resolves from a RESOLVED SPEC
 * (the settings chain's output) and the one builder here wires it to
 * pi-ai's federated catalogs.
 *
 * An "engine" is the model + the stream function the agent loop runs on —
 * the two things a test fake replaces. Production engines resolve the model
 * from pi-ai's static catalogs and stream through the same Models
 * collection.
 */

export interface PiEngine {
	model: Model<Api>;
	streamFn: StreamFunction;
	/** The initially resolved (config-or-settings, CLAMPED) thinking level.
	 *  Custom streams re-resolve the original preference per operation. */
	level?: ThinkingLevel;
}

export type { ThinkingLevel };

// Route handlers can have separate module instances in Next.js. All of
// their collections see the same validated overlay without changing auth.
const CATALOG_KEY = Symbol.for("lh.model-catalog-overlay");
const catalogGlobal = globalThis as typeof globalThis & { [CATALOG_KEY]?: ReadonlyMap<string, readonly Model<Api>[]> };

export function setModelCatalogOverlay(models: ReadonlyMap<string, readonly Model<Api>[]>): void {
	catalogGlobal[CATALOG_KEY] = models;
}

function withCatalogOverlay(provider: Provider): Provider {
	return {
		...provider,
		getModels: () => {
			const extra = catalogGlobal[CATALOG_KEY]?.get(provider.id);
			return extra?.length ? [...provider.getModels(), ...extra] : provider.getModels();
		},
		getAllModels: () => {
			const base = provider.getAllModels?.() ?? provider.getModels();
			const extra = catalogGlobal[CATALOG_KEY]?.get(provider.id);
			return extra?.length ? [...base, ...extra] : base;
		},
	};
}

/** The process-wide pi-ai Models collection for the LEGACY single-user path
 *  (desktop / dev / tests: no hosted user in scope). */
let collection: MutableModels | undefined;
interface ProviderSource {
	sync(models: MutableModels): void;
	isCustom(id: string): boolean;
}
let providerSource: ProviderSource | undefined;

/** How to build one user's collection (injected by the server — the agent
 *  layer never reads the key store). `currentUserTag()` is undefined outside
 *  hosted mode, which selects the single legacy collection. */
interface UserAuthSource {
	currentUserTag(): string | undefined;
	build(userTag: string): AuthContext;
}
let userAuthSource: UserAuthSource | undefined;
export function configureUserAuthContext(source: UserAuthSource): void {
	userAuthSource = source;
}
/** One collection PER USER, on globalThis (the repo's singleton idiom: every
 *  separately compiled Next entry sees the same map). A user's collection
 *  carries that user's auth context, so their keys serve only their turns. */
interface UserCollection { policy: OperatorModels | null; models: MutableModels }
interface UserCollectionsGlobal { __lhUserModels?: Map<string, UserCollection> }
function userCollections(): Map<string, UserCollection> {
	const g = globalThis as typeof globalThis & UserCollectionsGlobal;
	return (g.__lhUserModels ??= new Map());
}

/** Configuration IO is injected by the server; the agent never imports stores. */
export function configureProviderSource(source: ProviderSource): void {
	// Server module re-evaluation can replace the source while this collection
	// survives. Retire only the previous source's routes, not built-ins.
	if (collection && providerSource) {
		for (const provider of collection.getProviders()) {
			if (providerSource.isCustom(provider.id)) collection.deleteProvider(provider.id);
		}
	}
	providerSource = source;
}

/** The operator's shared-inference policy (injected by the server — the agent
 *  layer never reads the file). null = none: pure BYOK. */
let operatorPolicy: (() => OperatorModels | null) | undefined;
export function configureOperatorModels(policy: () => OperatorModels | null): void {
	operatorPolicy = policy;
}

/**
 * Operator endpoints, built once and shared by every user's collection: the
 * policy and the operator's environment do not vary per user, so the only
 * memo needed is on the policy object's identity. NOT registered through
 * configureProviderSource — that path deletes custom providers and re-reads
 * ONE user's settings on every sync.
 */
let operatorProviders: { policy: OperatorModels; providers: Provider[] } | undefined;
function operatorProvidersFor(policy: OperatorModels | null): Provider[] {
	if (!policy) return [];
	if (operatorProviders?.policy !== policy) {
		operatorProviders = { policy, providers: policy.endpoints.map((endpoint) => {
			if (endpoint.type === "litellm") return createLiteLLMProvider({
				id: endpoint.id, label: endpoint.label, baseUrl: endpoint.baseUrl, apiKeyEnv: endpoint.apiKeyEnv,
				allowedIds: endpoint.models && new Set(endpoint.models.map((model) => model.id)),
			});
			const models = endpoint.models ?? [];
			return buildOpenAiCompatibleProvider({
				baseUrl: normalizeBaseUrl(endpoint.baseUrl),
				models: models.map(({ id, reasoning, vision, contextWindow, maxTokens }) => ({ id, reasoning, image: vision, context: contextWindow, maxTokens })),
				apiKeyEnv: endpoint.apiKeyEnv,
				options: {
					providerId: endpoint.id,
					label: endpoint.label,
					cost: Object.fromEntries(models.filter((m) => m.cost).map((m) => [m.id, m.cost!])),
				},
			});
		}) };
	}
	return operatorProviders.providers;
}

/** Build a fresh collection with every provider registered (the one-time
 *  init body, shared by the legacy and the per-user paths). */
function buildCollection(operator: OperatorModels | null, authContext?: AuthContext): MutableModels {
	const built = createModels({ identity: APP_IDENTITY, ...(authContext ? { authContext } : {}) });
	if (operator && operator.allowUserModels !== true) {
		for (const provider of operatorProvidersFor(operator)) built.setProvider(provider);
		return built;
	}
	for (const provider of builtinProviders()) {
		// Keep the native Bedrock implementation reachable by standalone tracing.
		// Pi's default Node-only loader hides this import from bundlers. Only
		// replace its lazy forwarding; preserve the native factory's auth/catalog.
		built.setProvider(withCatalogOverlay(provider.id === "amazon-bedrock"
			? { ...provider, ...lazyApi(() => import("@earendil-works/pi-ai/api/bedrock-converse-stream")) }
			: provider));
	}
	built.setProvider(createClaudeCodeProvider(streamClaudeCode));
	// App-registered providers (LiteLLM when LITELLM_BASE_URL is set). Its
	// catalog is fetched from the proxy; start that now so background jobs
	// that run before the first /api/models call can resolve their models.
	const litellm = liteLLMProvider();
	if (litellm) {
		built.setProvider(litellm);
		void refreshLiteLLMModels(built);
	}
	// Operator endpoints LAST, so they are the final word for their own ids.
	// (The policy's validator refuses ids that collide with builtins, so this
	// order never shadows one.)
	for (const provider of operatorProvidersFor(operator)) built.setProvider(provider);
	return built;
}

/** The pi-ai Models collection — EVERY builtin provider's catalog (model
 *  slots wave, 2026-09-20): engines and the picker resolve against all of
 *  pi-ai's per-provider catalogs, so a settings slot can pin any native
 *  model id.
 *
 *  HOSTED MODE: the CALLING user's collection, with that user's auth context
 *  — their keys resolve from their own auth.json and are invisible to every
 *  other user. Outside hosted mode (or with no user in scope) this is the
 *  single process-wide collection, resolved from the environment exactly as
 *  before. A provider with no key simply fails its stream with "not
 *  configured" — honest, late, and unreachable through the picker, which
 *  gates on keyPresent. */
export function piModels(): MutableModels {
	const userTag = userAuthSource?.currentUserTag();
	if (userTag === undefined) {
		collection ??= buildCollection(operatorPolicy?.() ?? null);
		providerSource?.sync(collection);
		return collection;
	}
	const collections = userCollections();
	const policy = operatorPolicy?.() ?? null;
	let entry = collections.get(userTag);
	if (!entry || entry.policy !== policy) {
		entry = { policy, models: buildCollection(policy, userAuthSource!.build(userTag)) };
		collections.set(userTag, entry);
	}
	if (!policy || policy.allowUserModels === true) providerSource?.sync(entry.models);
	return entry.models;
}

/** OpenRouter API key (BYOK); tests never read this — they inject engines. */
export function openRouterApiKey(): string | undefined {
	return process.env.OPENROUTER_API_KEY || undefined;
}

/** A fully-resolved model pin — the shape every engine now comes from:
 *  the settings-resolution chain's output (role override → slot, or the
 *  chat's conversation chain). thinkingLevel is OPTIONAL: unset means
 *  the baked default resolves here (owner 2026-09-22) — the first entry
 *  of DEFAULT_THINKING_ORDER the model supports. */
export interface ResolvedModelSpec {
	provider: string;
	id: string;
	thinkingLevel?: ThinkingLevel;
}

/** The first entry of the baked default order the model supports (owner,
 *  2026-09-22). A non-reasoning model reports exactly ["off"], so the
 *  order walk lands there naturally. */
export function defaultThinkingLevel(model: Model<Api>): ThinkingLevel {
	const supported = getSupportedThinkingLevels(model);
	for (const level of DEFAULT_THINKING_ORDER) {
		if (supported.includes(level)) return level;
	}
	return supported[0] ?? "off";
}

const GEMINI_SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Gemini 3+ requires a signature on the first function call of each model
 * step. Pi strips foreign signatures in `google-shared.js`; use Google's
 * documented migration sentinel, leaving parallel siblings and native
 * signatures untouched (including signatures on text or thinking parts).
 * https://ai.google.dev/gemini-api/docs/generate-content/thought-signatures
 */
export function ensureGeminiFunctionCallSignatures(payload: unknown): unknown {
	if (!isPlainRecord(payload) || !Array.isArray(payload.contents)) return payload;
	let contentsChanged = false;
	const nextContents = payload.contents.map((entry) => {
		if (!isPlainRecord(entry) || entry.role !== "model" || !Array.isArray(entry.parts)) return entry;
		const firstCall = entry.parts.findIndex((part) => isPlainRecord(part) && part.functionCall != null);
		if (firstCall === -1) return entry;
		const part = entry.parts[firstCall];
		if (typeof part.thoughtSignature === "string" && part.thoughtSignature.length > 0) return entry;
		const nextParts = entry.parts.slice();
		nextParts[firstCall] = { ...part, thoughtSignature: GEMINI_SKIP_THOUGHT_SIGNATURE };
		contentsChanged = true;
		return { ...entry, parts: nextParts };
	});
	return contentsChanged ? { ...payload, contents: nextContents } : payload;
}

function withGoogleSignatureGuard(
	model: Model<Api>,
	requestOptions: SimpleStreamOptions,
): SimpleStreamOptions {
	if (model.api !== "google-generative-ai" && model.api !== "google-vertex") {
		return requestOptions;
	}
	// Gemini 2.5 and earlier do not require signatures. Moving aliases may
	// resolve to Gemini 3 or later; do not apply this repair to Gemma or other
	// models that merely share a Google transport.
	const id = model.id.toLowerCase();
	const major = id.match(/^gemini-(\d+)/)?.[1];
	if (!(major && Number(major) >= 3) && !/^gemini-(?:flash|flash-lite|pro)-latest$/.test(id)) {
		return requestOptions;
	}
	const callerOnPayload = requestOptions.onPayload;
	return {
		...requestOptions,
		onPayload: async (payload, targetModel) => {
			const replaced = await callerOnPayload?.(payload, targetModel);
			const prepared = replaced !== undefined ? replaced : payload;
			const repaired = ensureGeminiFunctionCallSignatures(prepared);
			// Background capture's caller hook sees the payload before repair.
			// Replace that diagnostic snapshot with the final prepared body.
			if (repaired !== prepared) capturePreparedBackgroundPayload(repaired, targetModel);
			return repaired;
		},
	};
}

/** The production engine for a RESOLVED spec (model slots wave,
 *  2026-09-20): provider-aware catalog lookup + thinking clamp. The API
 *  key is resolved by pi-ai itself from the environment per request (the
 *  keys seam reflects file-saved keys into env), so the engine never
 *  hardcodes OpenRouter's. */
export function piEngineForSpec(spec: ResolvedModelSpec, background: boolean | (() => boolean) = true, lifecycle?: ChatGPTDispatchLifecycle, cacheRetention?: () => CacheRetention | undefined): PiEngine {
	const models: Models = piModels();
	const policy = operatorPolicy?.() ?? null;
	if (!operatorAllowsModel(policy, spec)) throw new Error(MODEL_SELECTION_MANAGED);
	const nativeId = nativeSubscriptionId(spec.provider);
	const registeredModel = spec.provider === ANTIGRAVITY_PROVIDER ? antigravityModel(spec.id)
		: spec.provider === "chatgpt" ? chatGPTModel(spec.id) : nativeId ? nativeSubscriptionModel(spec.provider, spec.id) : models.getModel(spec.provider, spec.id);
	const custom = providerSource?.isCustom(spec.provider) ?? false;
	// Custom endpoint owners authorize image attempts independently of sparse
	// discovery metadata. Never promote the registered/catalog capabilities.
	const permitImages = (value: Model<Api>): Model<Api> => ({ ...value, input: ["text", "image"] });
	const model = custom && registeredModel ? permitImages(registeredModel) : registeredModel;
	if (!model) {
		throw new Error(`${spec.provider} catalog has no model ${spec.id}`);
	}
	// UNSET level → the baked default order (first entry the model
	// supports); SET level → pi's native nearest-clamp (model swaps keep
	// the user's intent and adapt honestly).
	const thinkingPreference = spec.thinkingLevel;
	const level = thinkingPreference
		? clampThinkingLevel(model, thinkingPreference)
		: defaultThinkingLevel(model);
	// ACP is an independent managed agent, not a Pi API transport. Keep model
	// metadata for the app's configuration and refuse accidental raw calls.
	if (model.provider === ANTIGRAVITY_PROVIDER) return { model, level, streamFn: rejectAntigravityStream };
	// A lesson's agent loop can stay alive through many tool calls. Remember
	// only that this is a custom route, never its configuration for that run.
	return {
		model,
		level,
		// The agent loop forwards state.thinkingLevel as `reasoning` (undefined
		// = off on pi-ai's scale). Built-ins keep the factory clamp; custom
		// requests re-resolve thinking against their current metadata below.
		streamFn: (requestModel, context, options) => {
			// A live loop must not keep using an old route after a policy change.
			if ((operatorPolicy?.() ?? null) !== policy) {
				return lazyStream(requestModel, async () => { throw new Error("Model policy changed. Retry the request."); });
			}
			// Read the slot preference for every operation, not just engine creation.
			// Unset adds NOTHING: native defaults/env and explicit caller options survive.
			const retention = cacheRetention?.();
			const requestOptions = {
				...options,
				...(retention !== undefined ? { cacheRetention: retention } : {}),
				reasoning: level === "off" ? undefined : level,
			};
			if (custom) {
				// Revalidate before EVERY upstream model operation, including later
				// tool-loop steps. Resolve thinking from the ORIGINAL preference (or
				// existing default order), not a previous metadata snapshot's clamp.
				// Pi retains the setup of an operation already in flight.
				const current = piModels();
				const currentModel = current.getModel(spec.provider, spec.id);
				if (!currentModel) return lazyStream(requestModel, async () => { throw new Error("The selected custom model is unavailable."); });
				const currentLevel = thinkingPreference
					? clampThinkingLevel(currentModel, thinkingPreference)
					: defaultThinkingLevel(currentModel);
				const customModel = permitImages(currentModel);
				return current.streamSimple(
					customModel,
					context,
					{ ...requestOptions, reasoning: currentLevel === "off" ? undefined : currentLevel },
				);
			}
			const purpose = typeof background === "function" ? background : () => background;
			const stream = spec.provider === "chatgpt" ? chatGPTStream(purpose, lifecycle) : nativeId ? nativeSubscriptionStream(models.getProvider(nativeId)!, purpose, lifecycle) : models.streamSimple.bind(models);
			// Direct Anthropic auth is resolved per request. Keep full replay: Pi's
			// message-thread fingerprint does not include that rotating credential.
			const wireModel = requestModel.provider === "anthropic" && requestModel.api === "anthropic-messages"
				? { ...requestModel, compat: { ...requestModel.compat, supportsMessageThreads: false } }
				: requestModel;
			return stream(wireModel, context, withGoogleSignatureGuard(wireModel, requestOptions));
		},
	};
}

/** The LEGACY role entry point — BYOK made it an honest THROWER (owner,
 *  2026-09-22): no factory pins exist to fall back to, and this module
 *  cannot read settings (architecture law — the agent layer never
 *  imports the server layer). Production resolves the chain in
 *  chat-handler and ALWAYS injects engines; reaching this means a
 *  wiring bug, so it fails loudly instead of guessing a model. */
export function piEngineFor(role: ModelRole): PiEngine {
	throw new Error(
		`no configured model for role "${role}" — set your model slots (settings → models)`,
	);
}
