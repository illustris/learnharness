/**
 * PER-USER PROVIDER KEYS (hosted multi-user wave).
 *
 * In hosted mode one process serves many users, and process.env is shared
 * by all of them. A user's BYOK keys therefore NEVER enter the environment
 * (src/server/keys.ts): they are resolved per user, from that user's own
 * auth.json, through the pi-ai auth context built here — one per user's
 * Models collection (src/agent/models.ts piModels()).
 *
 * pi-ai consults the collection's authContext for every plain-key provider
 * (auth/helpers.js envApiKeyAuth → ctx.env(envVar)), so a key saved by user
 * A is invisible to user B's turns by construction. Verified against the
 * installed pi-ai: a collection with a custom context resolves keys from it
 * and never from process.env, even when the variable IS set there.
 *
 * The agent layer may not import the store, so the context factory is
 * INJECTED here (the same direction as configureProviderSource) and handed
 * to the agent layer as a plain function.
 */

import { defaultProviderAuthContext, type AuthContext } from "@earendil-works/pi-ai";
import { runAs, scopedUser, scopedUserTag } from "../core/user-context.ts";
import { configureUserAuthContext } from "../agent/models.ts";
import { authStore } from "../store/auth.ts";

/** Names the OPERATOR owns (Phase C: shared inference endpoints). Their values
 *  legitimately live in the environment and are resolved from it for every
 *  user; a user's auth.json can never supply them. Empty until the operator
 *  policy registers its endpoints' apiKeyEnv names. */
const operatorEnvNames = new Set<string>();
export function registerOperatorEnvNames(names: readonly string[]): void {
	operatorEnvNames.clear();
	for (const name of names) operatorEnvNames.add(name);
}
export function isOperatorEnvName(name: string): boolean {
	return operatorEnvNames.has(name);
}

/** Read a key for ONE user. `userTag` is the validated registry tag (the
 *  same one scopedId() and dataRoot() key on), so the lookup lands in that
 *  user's auth.json whatever the raw sub looks like. */
export function userKeyValue(userTag: string, name: string): Promise<string | undefined> {
	if (isOperatorEnvName(name)) return defaultProviderAuthContext().env(name);
	// Resolved per call, not captured: a key the user saves mid-session is
	// visible to their very next turn, with no restart.
	return Promise.resolve(runAs({ sub: userTag }, () => authStore.authVars()[name]));
}

/** The pi-ai auth context for ONE user's Models collection. */
export function userAuthContext(userTag: string): AuthContext {
	return {
		env: (name) => userKeyValue(userTag, name),
		fileExists: (path) => defaultProviderAuthContext().fileExists(path),
	};
}

/** Wire the agent layer: build per-user collections with this context. */
configureUserAuthContext({
	currentUserTag: scopedUserTag,
	build: userAuthContext,
});
