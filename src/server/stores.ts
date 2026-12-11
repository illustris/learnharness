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
import { resolveSettings, type EffectiveSettings } from "../core/settings-resolution.ts";
import { syncCustomProvider } from "./custom-provider.ts";
import { applyOperatorModels } from "../core/operator-models.ts";
import { loadOperatorModels } from "./operator-models.ts";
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

/**
 * The resolved view of the settings record (core/settings-resolution.ts):
 * every knob concrete over its factory default — EXCEPT MODELS (BYOK all
 * the way down, owner 2026-09-22): no factory pins exist, so an unset model
 * slot resolves to null and per-need refusal gates fire downstream. Read
 * fresh on every call — the record is a small file and turns are rare, so
 * no caching layer (stale toggles after a settings PUT would be worse).
 *
 * HOSTED MODE: an unset slot is then filled from the OPERATOR's policy
 * (operator-models.json), so every user has working models without
 * configuring anything. A slot the user set themselves always wins. With no
 * policy this is the plain resolved record — unchanged. The policy is read
 * fresh each call, so an operator edit applies without a restart; an INVALID
 * policy throws here, loudly, exactly as at boot.
 */
export function effectiveSettings(): EffectiveSettings {
	const record = settingsStore.readSettings();
	const base = resolveSettings(record);
	const operator = loadOperatorModels();
	if (!operator) return base;
	return { ...base, models: applyOperatorModels(base.models, record?.models, operator) };
}

// Runtime policy is supplied at the composition root, never imported by agents.
configureWorkerRequestAdmission(() => effectiveSettings().agent.workerRequestConcurrency);

// Boot: register the custom endpoint (when configured) into piModels(); the
// POST /api/custom-provider route re-syncs after every connect.
syncCustomProvider();
