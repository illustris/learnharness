/**
 * OPERATOR-MODEL WIRING (hosted multi-user wave) — the server side of C2.
 *
 * The policy is server-owned (it reads a file); the agent layer builds the
 * pi-ai collections. So the policy is INJECTED here, the same direction as
 * configureProviderSource / configureUserAuthContext:
 *
 *   configureOperatorModels(() => policy | null)
 *
 * The agent layer calls it inside each collection build and registers every
 * endpoint as a provider. The endpoints are identical for every user (the
 * policy and the operator's environment do not vary per user), so the
 * construction is shared; only the KEY resolution differs, and that happens
 * per user through the auth context (src/server/user-keys.ts).
 */

import { operatorEnvNames } from "../core/operator-models.ts";
import { configureOperatorModels } from "../agent/models.ts";
import { registerOperatorEnvNames } from "./user-keys.ts";
import { loadOperatorModels } from "./operator-models.ts";

let registeredEnvNames: string | undefined;

/** The policy the agent layer should register, or null for none. Also keeps
 *  the operator's key NAMES registered with the per-user auth context, so
 *  those names — and only those — resolve from the operator's environment. */
function currentPolicy(): ReturnType<typeof loadOperatorModels> {
	const policy = loadOperatorModels();
	if (policy) {
		const names = operatorEnvNames(policy);
		const fingerprint = names.join("\u0000");
		if (fingerprint !== registeredEnvNames) {
			registerOperatorEnvNames(names);
			registeredEnvNames = fingerprint;
		}
	}
	return policy;
}

configureOperatorModels(currentPolicy);
