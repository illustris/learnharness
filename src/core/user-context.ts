/**
 * THE USER SCOPE (hosted multi-user wave): one AsyncLocalStorage store
 * on globalThis (the established idiom — background-capture.ts, the turn
 * registries) holding the authenticated user a piece of work belongs to.
 *
 * Lives in core because EVERY layer needs it: stores resolve their data
 * root from it (config.ts userPaths()), the server enters it at every
 * request (request-user.ts), agents stamp events with it, and the agent
 * layer may not import src/server (the import law). Core imports nothing
 * but node:async_hooks.
 *
 * Desktop / plain `next dev` never enter a scope; every accessor then
 * reports "no user" and callers fall back to the single-user behavior,
 * byte-for-byte as before.
 */

import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

export interface RequestUser {
	/** The OIDC `sub` — the user's stable identity and the directory name
	 *  under <data>/users (after validation, see userDirectory). */
	sub: string;
	email?: string;
	name?: string;
}

interface LhUserGlobal {
	__lhUserContext?: AsyncLocalStorage<RequestUser>;
}

function storage(): AsyncLocalStorage<RequestUser> {
	const g = globalThis as typeof globalThis & LhUserGlobal;
	return (g.__lhUserContext ??= new AsyncLocalStorage<RequestUser>());
}

/** Run `fn` as `user`. Every awaited continuation, timer and stream
 *  closure scheduled inside inherits the scope; work detached from it
 *  (setTimeout, a stream's start/pull, a `.then` after the request ended)
 *  MUST be re-entered through src/server/user-scope.ts. */
export function runAs<T>(user: RequestUser, fn: () => T): T {
	return storage().run(user, fn);
}

/** The current user, or undefined outside any scope. */
export function currentUser(): RequestUser | undefined {
	return storage().getStore();
}

/** The current user; throws outside a scope. Use where a missing scope is
 *  a wiring bug, never a state to paper over. */
export function requireCurrentUser(): RequestUser {
	const user = currentUser();
	if (!user) throw new Error("No user scope");
	return user;
}

/** The user whose per-user records apply right now: only in HOSTED mode
 *  (LH_OIDC_ISSUER set — the same switch src/server/hosted-config.ts reads;
 *  core and config.ts may not import the server layer, so THIS is the one
 *  shared definition). Outside hosted mode a scope may still be entered (the
 *  route wrappers' inert LOCAL_USER, a test's runAs) and must NOT namespace
 *  or relocate anything: the single user's keys and paths stay exactly as
 *  before. */
export function scopedUser(): RequestUser | undefined {
	if (process.env.LH_OIDC_ISSUER === undefined) return undefined;
	return currentUser();
}

/** A registry key for one user's record. Process-global Maps keyed by a
 *  bare chatId/jobId would collide across users; keying at the point of
 *  use keeps the registries themselves untouched. Outside hosted mode the
 *  id is returned bare — the legacy single-user key.
 *
 *  The user part is the VALIDATED directory name (never the raw sub), so it
 *  never contains ":" — which is what lets scopedUserOf() split a key back
 *  unambiguously, and keeps a registry key aligned with its data root. */
export function scopedId(id: string): string {
	const user = scopedUser();
	return user ? `${userDirectoryName(user.sub)}:${id}` : id;
}

/** The tag that prefixes this user's registry keys (the validated directory
 *  name), or undefined outside hosted mode / a scope. For registries that
 *  stamp records with an owner instead of scoping their keys. */
export function scopedUserTag(): string | undefined {
	const user = scopedUser();
	return user ? userDirectoryName(user.sub) : undefined;
}

/** The user a registry key belongs to, or undefined for a legacy bare key.
 *  Only the FIRST ":" separates: ids (chat_…, job_…) are free of it, but
 *  the split must not depend on that. */
export function scopedUserOf(key: string): string | undefined {
	const at = key.indexOf(":");
	return at === -1 ? undefined : key.slice(0, at);
}

/** The bare id inside a registry key. */
export function bareIdOf(key: string): string {
	const at = key.indexOf(":");
	return at === -1 ? key : key.slice(at + 1);
}

/** The fixed identity desktop / plain dev runs as, so the withUser
 *  wrappers are inert there (the scope exists but names one user). */
export const LOCAL_USER: RequestUser = Object.freeze({ sub: "local" });

/** Subs become directory names only when they are plainly safe; anything
 *  else is hashed (never trust the identity provider's shape). */
const SAFE_SUB = /^[A-Za-z0-9_-]{1,128}$/;

export function userDirectoryName(sub: string): string {
	if (SAFE_SUB.test(sub)) return sub;
	return `u_${createHash("sha256").update(sub).digest("base64url")}`;
}

