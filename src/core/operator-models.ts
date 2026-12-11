/**
 * THE OPERATOR MODEL POLICY (hosted multi-user wave) — pure schema and
 * resolution, no IO. Lives in core because both the server (reads the file,
 * composes settings) and the agent layer (registers the endpoints as pi-ai
 * providers) need it, and core is importable by every layer.
 *
 * The operator defines the shared inference backends ONCE; every user then
 * has working models without configuring anything. A user's own slot choice
 * still wins where the policy allows it (allowUserModels).
 */

import { z } from "zod";
import type { ThinkingLevel } from "../../config.ts";
import type { ModelSlotName, ModelsSettings } from "./settings.ts";
import type { EffectiveSlot } from "./settings-resolution.ts";

export const OPERATOR_MODELS_VERSION = 1 as const;

/** What a user is told when the operator has reserved model selection. Lives
 *  in core so the server (the 403 body) and the browser (the disabled control)
 *  show the SAME sentence. */
export const MODEL_SELECTION_MANAGED = "Model selection is managed by your administrator.";

/** Endpoint id: becomes the pi-ai provider id. Lowercase, URL/identifier safe. */
const ENDPOINT_ID = /^[a-z][a-z0-9_-]{0,31}$/;

const cost = z.object({
	input: z.number().nonnegative(),
	output: z.number().nonnegative(),
	cacheRead: z.number().nonnegative(),
	cacheWrite: z.number().nonnegative(),
}).strict();

/** One model the operator publishes. Costs are per-million USD (pi's unit). */
export const operatorModelSchema = z.object({
	id: z.string().min(1).max(200),
	reasoning: z.boolean().optional(),
	vision: z.boolean().optional(),
	contextWindow: z.number().int().positive().optional(),
	maxTokens: z.number().int().positive().optional(),
	cost: cost.optional(),
}).strict();

const litellmEndpoint = z.object({
	id: z.string().regex(ENDPOINT_ID),
	label: z.string().min(1).max(80),
	type: z.literal("litellm"),
	baseUrl: z.string().url(),
	apiKeyEnv: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/, "an environment-variable NAME (letters, digits, underscore)"),
	models: z.array(operatorModelSchema).optional(),
}).strict();

const openAiCompatibleEndpoint = z.object({
	id: z.string().regex(ENDPOINT_ID),
	label: z.string().min(1).max(80),
	type: z.literal("openai-compatible"),
	baseUrl: z.string().url(),
	apiKeyEnv: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/, "an environment-variable NAME (letters, digits, underscore)"),
	/** Required: this endpoint type has no catalog to discover. */
	models: z.array(operatorModelSchema).min(1),
}).strict();

export const operatorModelsSchema = z.object({
	version: z.literal(OPERATOR_MODELS_VERSION),
	endpoints: z.array(z.union([litellmEndpoint, openAiCompatibleEndpoint])),
	slots: z.object({
		strong: z.object({ endpoint: z.string(), id: z.string(), thinkingLevel: z.string().optional() }).strict(),
		cheap: z.object({ endpoint: z.string(), id: z.string(), thinkingLevel: z.string().optional() }).strict(),
		vision: z.object({ endpoint: z.string(), id: z.string(), thinkingLevel: z.string().optional() }).strict(),
	}).strict(),
	/** Default true (owner decision): users may pick models and slots. */
	allowUserModels: z.boolean().optional(),
}).strict();

export interface OperatorModel {
	id: string;
	reasoning?: boolean;
	vision?: boolean;
	contextWindow?: number;
	maxTokens?: number;
	cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
}
export interface OperatorEndpoint {
	id: string;
	label: string;
	type: "litellm" | "openai-compatible";
	baseUrl: string;
	/** The NAME of the environment variable holding the key — never the key. */
	apiKeyEnv: string;
	models?: OperatorModel[];
}
export interface SlotRef {
	endpoint: string;
	id: string;
	thinkingLevel?: ThinkingLevel;
}
export interface OperatorModels {
	version: 1;
	endpoints: OperatorEndpoint[];
	slots: { strong: SlotRef; cheap: SlotRef; vision: SlotRef };
	allowUserModels: boolean;
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Provider ids an operator endpoint may NOT take: pi-ai's builtins, plus the
 *  ids this app registers itself. An endpoint that shadowed one of them would
 *  silently replace it for every user. The builtin list comes from pi-ai so it
 *  cannot drift; core stays free of that import by taking it as a parameter. */
export const APP_REGISTERED_PROVIDER_IDS = ["custom", "litellm", "claude-code", "antigravity", "chatgpt", "github-copilot-subscription", "xai-subscription"] as const;

/** The user key names the pure validator refuses for an operator apiKeyEnv by
 *  default. The full catalog (core/auth-keys.ts) is passed by the server
 * loader; this keeps the module importable without that catalog. */
const DEFAULT_USER_KEY_NAMES: readonly string[] = [];

/** Parse and validate a policy document. Throws with a readable message on any
 *  violation — the caller decides whether that is fatal (boot) or a report.
 *  `reservedIds` are provider ids an endpoint id may not collide with. */
export function parseOperatorModels(raw: unknown, reservedIds: Iterable<string> = APP_REGISTERED_PROVIDER_IDS, userKeyNamesIterable: Iterable<string> = DEFAULT_USER_KEY_NAMES): OperatorModels {
	const parsed = operatorModelsSchema.safeParse(raw);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		throw new Error(`operator-models.json is invalid: ${issue ? `${issue.path.join(".") || "(root)"}: ${issue.message}` : "unknown shape"}`);
	}
	const policy = parsed.data;
	const byId = new Map(policy.endpoints.map((endpoint) => [endpoint.id, endpoint]));
	const fail = (message: string): never => { throw new Error(`operator-models.json is invalid: ${message}`); };
	if (byId.size !== policy.endpoints.length) fail("endpoint ids must be unique");
	const reserved = new Set(reservedIds);
	const userKeyNames = new Set(userKeyNamesIterable);
	for (const endpoint of policy.endpoints) {
		if (reserved.has(endpoint.id)) fail(`endpoint id "${endpoint.id}" is reserved by a built-in provider; choose another id`);
		if (userKeyNames.has(endpoint.apiKeyEnv)) fail(`endpoint "${endpoint.id}" apiKeyEnv "${endpoint.apiKeyEnv}" is a user key name; the operator's key must live under its own name`);
	}
	for (const [slot, ref] of Object.entries(policy.slots)) {
		const endpoint = byId.get(ref.endpoint);
		if (!endpoint) fail(`slots.${slot}.endpoint "${ref.endpoint}" is not a defined endpoint`);
		// A litellm endpoint may leave its catalog to discovery, so only a
		// declared model list is checked for membership.
		else if (endpoint.models && !endpoint.models.some((model) => model.id === ref.id)) fail(`slots.${slot}.id "${ref.id}" is not in endpoint "${ref.endpoint}"'s models`);
		if (ref.thinkingLevel !== undefined && !(THINKING_LEVELS as readonly string[]).includes(ref.thinkingLevel)) fail(`slots.${slot}.thinkingLevel "${ref.thinkingLevel}" is not a thinking level`);
	}
	const slots = Object.fromEntries(
		(Object.entries(policy.slots) as [ModelSlotName, { endpoint: string; id: string; thinkingLevel?: string }][]).map(([name, ref]) => [
			name,
			{ endpoint: ref.endpoint, id: ref.id, ...(ref.thinkingLevel ? { thinkingLevel: ref.thinkingLevel as ThinkingLevel } : {}) },
		]),
	) as OperatorModels["slots"];
	return {
		version: OPERATOR_MODELS_VERSION,
		endpoints: policy.endpoints,
		slots,
		allowUserModels: policy.allowUserModels ?? true,
	};
}

/** Every environment-variable name the policy reads — the only names a user's
 *  auth.json may never supply, and the only ones resolved from the operator's
 *  environment for every user. */
export function operatorEnvNames(policy: OperatorModels): string[] {
	return [...new Set(policy.endpoints.map((endpoint) => endpoint.apiKeyEnv))];
}

/** The endpoint a slot reference points to. */
export function endpointOf(policy: OperatorModels, id: string): OperatorEndpoint | undefined {
	return policy.endpoints.find((endpoint) => endpoint.id === id);
}

/** An operator slot as the FLAT effective-slot shape consumers already read
 *  (provider = the endpoint id, which is the pi-ai provider id). The thinking
 *  level is passed through untouched: unset means the engine's own default
 *  order resolves it, exactly as for a user's unset slot. */
function effectiveSlot(ref: SlotRef): EffectiveSlot {
	return { provider: ref.endpoint, id: ref.id, ...(ref.thinkingLevel ? { thinkingLevel: ref.thinkingLevel } : {}) };
}

/**
 * Compose the effective model slots: for each slot, the USER's choice when
 * they made one, else the OPERATOR's. With no policy (outside hosted mode, or
 * no file) this is the identity — the single-user behavior, unchanged.
 */
export function applyOperatorModels(
	userSlots: Record<ModelSlotName, EffectiveSlot | null>,
	record: ModelsSettings | undefined,
	policy: OperatorModels | null,
): Record<ModelSlotName, EffectiveSlot | null> {
	if (!policy) return userSlots;
	const next = { ...userSlots };
	for (const name of ["strong", "cheap", "vision"] as const) {
		if (record?.[name]?.model) continue; // the user's own pick wins
		next[name] = effectiveSlot(policy.slots[name]);
	}
	return next;
}
