/**
 * THE COMPOSITION ROOT for storage — the single place concrete store
 * adapters are wired. Everything else (core, services, agents) codes against
 * the port types in core/ports.ts and receives instances through this
 * module. Swapping the fs adapter for SQLite later changes exactly this
 * file (and the adapter implementations in src/store/).
 */

import { chatStore } from "../store/chats.ts";
import { graphStore } from "../store/graph.ts";
import { sourceOrganizationStore } from "../store/source-organization.ts";
import { jobStore } from "../store/jobs.ts";
import { settingsStore } from "../store/settings.ts";
import { themeStore } from "../store/themes.ts";
import { resolveConversationSpec, resolveSettings, resolveSlot, type EffectiveSettings } from "../core/settings-resolution.ts";
import type { ChatSettings } from "../core/contracts/chat.ts";
import { piModels } from "../agent/models.ts";
import { syncCustomProvider } from "./custom-provider.ts";
import { applyOperatorModels, permittedOverride } from "../core/operator-models.ts";
import { loadOperatorModels, operatorKeyPresent } from "./operator-models.ts";
import { hostedMode } from "./hosted-config.ts";
import { configureWorkerRequestAdmission } from "../agent/worker-request-admission.ts";
// Hosted mode: per-user provider keys. Importing this wires the agent
// layer's per-user pi-ai collections to each user's auth.json (and never to
// the shared environment) — it must precede the first collection build.
// The operator's shared-inference policy is wired the same way (the agent
// layer is told how to obtain it, and which key names are the operator's).
import "./user-keys.ts";
import "./operator-models-wiring.ts";
/** The wired adapters. Satisfies core/graph.ts's GraphDeps structurally. */
export const stores = {
	chatStore,
	graphStore,
	sourceOrganizationStore,
	jobStore,
	settingsStore,
	themeStore,
};

export type Stores = typeof stores;

/** Read a single policy snapshot for the session, slots and role overrides. */
export function inferenceSettings(chat?: ChatSettings) {
	const record = settingsStore.readSettings();
	const policy = loadOperatorModels();
	if (!policy) return { record, chat };
	const discovered = (model: { provider: string; id: string }) => {
		const endpoint = policy.endpoints.find((entry) => entry.id === model.provider);
		return !!endpoint && operatorKeyPresent(endpoint) && !!piModels().getModel(model.provider, model.id);
	};
	return {
		record: applyOperatorModels(record, policy, discovered),
		chat: permittedOverride(chat, policy, discovered),
	};
}

export function effectiveConversationSpec(settings?: ChatSettings) {
	const { chat, record } = inferenceSettings(settings);
	return resolveConversationSpec(chat, resolveSlot(record?.models?.strong));
}

export function freeRecallByDefault(): boolean {
	return process.env.LH_DEFAULT_QUIZZING?.trim() === "free" && hostedMode();
}

export function effectiveSettings(): EffectiveSettings {
	return resolveSettings(inferenceSettings().record, freeRecallByDefault());
}

// Runtime policy is supplied at the composition root, never imported by agents.
configureWorkerRequestAdmission(() => effectiveSettings().agent.workerRequestConcurrency);

// Boot: register the custom endpoint (when configured) into piModels(); the
// POST /api/custom-provider route re-syncs after every connect.
syncCustomProvider();
