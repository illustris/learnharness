/**
 * CARRY THE USER INTO DETACHED WORK (hosted multi-user wave).
 *
 * A request's user scope (core/user-context.ts) is entered by the route
 * wrapper and flows through awaited continuations of that request — but it
 * does NOT survive into work that outlives the request or starts outside
 * one: setTimeout/setInterval callbacks, a stream's start/pull closures, a
 * wake timer, boot recovery. Background turns and wake timers run with no
 * request at all.
 *
 * Every such continuation that reads or writes user data (the stores resolve
 * their root from the scope) MUST be re-entered through these helpers:
 *
 *   scopedTimeout(fn, ms)   like setTimeout, runs fn in the CURRENT user's scope
 *   scopedInterval(fn, ms)  the setInterval twin
 *   scoped(fn)              captures the current user now, runs fn in it later
 *
 * Outside hosted mode the scope is not user-bearing, so these are plain
 * setTimeout/setInterval/identity — today's behavior, unchanged.
 */
import { currentUser, runAs, type RequestUser } from "../core/user-context.ts";

/** The user to carry out of the current scope, or undefined when there is
 *  none worth carrying (desktop / dev / boot). */
function carried(): RequestUser | undefined {
	return currentUser();
}

/** setTimeout whose callback runs inside the scheduling user's scope. */
export function scopedTimeout(fn: () => void, ms: number): NodeJS.Timeout {
	const user = carried();
	if (!user) return setTimeout(fn, ms);
	return setTimeout(() => runAs(user, fn), ms);
}

/** setInterval whose callback runs inside the scheduling user's scope. */
export function scopedInterval(fn: () => void, ms: number): NodeJS.Timeout {
	const user = carried();
	if (!user) return setInterval(fn, ms);
	return setInterval(() => runAs(user, fn), ms);
}

/** Run fn later, inside the user that was current when `scoped` was CALLED
 *  (not when the returned function is invoked). Returns a promise because
 *  that is the shape of every continuation site. */
export function scoped<T>(fn: () => T | Promise<T>): () => Promise<T> {
	const user = carried();
	return async () => (user ? runAs(user, () => Promise.resolve(fn())) : Promise.resolve(fn()));
}
