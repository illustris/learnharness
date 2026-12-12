/**
 * THE OPERATOR MODEL POLICY LOADER (hosted multi-user wave).
 *
 * <LH_DATA_DIR>/operator-models.json is PROCESS-WIDE (not user data): the
 * operator defines the shared inference backends once. Read fresh on every
 * call — an edit applies without a restart.
 *
 * Failure law (owner: fail loud, never fall back to BYOK):
 *   • outside hosted mode            → null (the file is not consulted);
 *   • hosted, file ABSENT            → null: hosted mode runs as pure BYOK,
 *                                      a valid and documented configuration;
 *   • hosted, file INVALID           → THROWS the validator's message.
 */

import * as fs from "node:fs";
import path from "node:path";
import { PATHS } from "../../config.ts";
import { hostedMode } from "./hosted-config.ts";
import { MODEL_SELECTION_MANAGED, parseOperatorModels, APP_REGISTERED_PROVIDER_IDS, type OperatorEndpoint, type OperatorModels } from "../core/operator-models.ts";
export { MODEL_SELECTION_MANAGED };
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { AUTH_KEYS, MODEL_PROVIDER_ENV_VARS, CUSTOM_PROVIDER } from "../core/auth-keys.ts";

/** The policy file's location: the process-wide data root, never a user's. */
export function operatorModelsFile(): string {
	return path.join(/* turbopackIgnore: true */ PATHS.data, "operator-models.json");
}

// Compare file contents, not mtimes. Reuse the validated object across route
// bundles so per-user catalogs survive until the actual policy changes.
const cache = globalThis as typeof globalThis & { __lhOperatorPolicy?: { text: string; policy: OperatorModels } };

/** The current policy, or null when there is none to apply. Throws when a
 *  present file is invalid. */
export function loadOperatorModels(): OperatorModels | null {
	if (!hostedMode()) return null;
	const file = operatorModelsFile();
	let text: string;
	try {
		text = fs.readFileSync(/* turbopackIgnore: true */ file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; // hosted BYOK
		throw new Error(`operator-models.json could not be read: ${(error as Error).message}`);
	}
	if (cache.__lhOperatorPolicy?.text === text) return cache.__lhOperatorPolicy.policy;
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		throw new Error(`operator-models.json is invalid: not JSON (${(error as Error).message})`);
	}
	// Reserve pi-ai's OWN provider ids too (read from pi-ai, so the list never
	// drifts) on top of the app-registered ones the validator knows.
	// The operator's key names must never be names a USER can set (their
	// auth.json could otherwise supply the operator's key).
	const userKeyNames = [...AUTH_KEYS.map((key) => key.id), ...MODEL_PROVIDER_ENV_VARS, CUSTOM_PROVIDER.envVar];
	const policy = parseOperatorModels(raw, [...APP_REGISTERED_PROVIDER_IDS, ...builtinProviders().map((provider) => provider.id)], userKeyNames);
	cache.__lhOperatorPolicy = { text, policy };
	return policy;
}

/** Only the fixed-slot policy disables selection entirely. */
export function modelSelectionManaged(): boolean {
	return loadOperatorModels()?.allowUserModels === false;
}

/** The 403 for a model write under a managed policy, or null = no objection. */
export function modelSelectionRefusal(): Response | null {
	if (!modelSelectionManaged()) return null;
	return Response.json({ error: MODEL_SELECTION_MANAGED }, { status: 403, headers: { "Cache-Control": "no-store" } });
}

/** The operator endpoint published under this provider id, or undefined. */
export function operatorEndpoint(providerId: string): OperatorEndpoint | undefined {
	return loadOperatorModels()?.endpoints.find((endpoint) => endpoint.id === providerId);
}

/** Is the operator's key for an endpoint actually present in the environment?
 *  Read live, so exporting it takes effect without a restart. */
export function operatorKeyPresent(endpoint: OperatorEndpoint): boolean {
	const value = process.env[endpoint.apiKeyEnv];
	return typeof value === "string" && value.trim().length > 0;
}
