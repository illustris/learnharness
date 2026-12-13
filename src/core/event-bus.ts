/**
 * THE RUNTIME EVENT BUS (hosted multi-user wave) — emit/subscribe over the
 * vocabulary in ./events.ts. Split out of events.ts because the per-user
 * filter needs the request scope (node:async_hooks), while events.ts is
 * re-exported by the browser-facing core barrel and must stay pure.
 *
 * Server-only: server, agent and store layers import this directly. Nothing
 * under components/ or the core barrel may import it.
 *
 * PER-USER DELIVERY: a listener hears only events emitted in the SAME user's
 * scope. Outside hosted mode every listener hears every event, exactly as
 * before. In hosted mode an event emitted with NO user scope reaches nobody
 * — there is no one it could safely belong to (boot-time work enters a
 * scope per user before emitting). The owner never appears on the event: it
 * is kept beside the listener, so the wire payload is unchanged.
 */

import { scopedUser, userDirectoryName } from "./user-context.ts";
import type { ServerEvent, ServerEventListener, ServerEventType, ServerEvents } from "./events.ts";

interface LhEventBusGlobal {
	__lhEventBus?: Set<ServerEventListener>;
	__lhEventListenerUser?: WeakMap<ServerEventListener, string | undefined>;
}

/** The shared listener set — globalThis-backed so every Next module entry
 *  (and every layer) sees ONE bus. Ephemeral by design: a process restart
 *  drops the listeners with their connections; emitters never queue. */
function listeners(): Set<ServerEventListener> {
	const g = globalThis as typeof globalThis & LhEventBusGlobal;
	return (g.__lhEventBus ??= new Set());
}

/** The SSE route and an emitter can be separate Next bundles. Listener
 * ownership must share the same lifetime and scope as the listener set. */
const listenerUser = ((globalThis as typeof globalThis & LhEventBusGlobal).__lhEventListenerUser ??= new WeakMap());

/** The user whose events apply right now (the shared hosted-only rule). */
function eventUser(): string | undefined {
	const user = scopedUser();
	return user ? userDirectoryName(user.sub) : undefined;
}

/** Listen. Returns the unsubscribe function — the SSE route's cancel and
 *  any test cleanup call it; a dropped listener leaks nothing. In hosted
 *  mode the listener receives only events emitted in the SAME user's
 *  scope. */
export function subscribe(listener: ServerEventListener): () => void {
	const set = listeners();
	listenerUser.set(listener, eventUser());
	set.add(listener);
	return () => {
		set.delete(listener);
		listenerUser.delete(listener);
	};
}

/** Notify every listener that belongs to the emitting user. Zero matching
 *  subscribers is a no-op (no window open — the emission was for the
 *  stores' own bookkeeping anyway). One listener throwing must never break
 *  the others or the emitter: each call is isolated, the failure logged,
 *  the loop continues. */
export function emit<K extends ServerEventType>(type: K, payload: ServerEvents[K]): void {
	const hosted = process.env.LH_OIDC_ISSUER !== undefined;
	const emitter = eventUser();
	// Snapshot: a listener that unsubscribes (or subscribes) mid-emit must
	// not mutate the set under iteration.
	for (const listener of [...listeners()]) {
		if (hosted && (emitter === undefined || listenerUser.get(listener) !== emitter)) continue;
		try {
			listener({ type, ...payload } as ServerEvent);
		} catch (err) {
			console.error(`[events] listener failed on ${type}:`, err);
		}
	}
}
