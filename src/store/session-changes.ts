import { currentUser } from "../core/user-context.ts";
import { workspaceOwner } from "../core/workspace-use.ts";

/** Private persistence hints, never sent on the browser event bus. */
export type SessionMutation =
	| { kind: "created" | "saved" | "deleted"; chatId: string }
	| { kind: "graph" };

type Listener = (change: SessionMutation) => void;
const shared = globalThis as typeof globalThis & { __lhSessionChanges?: Map<string, Set<Listener>> };
const listeners = shared.__lhSessionChanges ??= new Map<string, Set<Listener>>();

function owner(): string | undefined {
	if (process.env.LH_OIDC_ISSUER !== undefined && !currentUser()) return undefined;
	return workspaceOwner();
}

export function onSessionChange(listener: Listener): () => void {
	const key = owner();
	if (key === undefined) return () => {};
	let set = listeners.get(key);
	if (!set) listeners.set(key, set = new Set());
	set.add(listener);
	return () => {
		if (set.delete(listener) && !set.size) listeners.delete(key);
	};
}

export function sessionChanged(change: SessionMutation): void {
	if (!listeners.size) return;
	const key = owner();
	if (key === undefined) return;
	const set = listeners.get(key);
	if (!set) return;
	for (const listener of [...set]) {
		try {
			const result: unknown = listener(change);
			if (result instanceof Promise) void result.catch(() => {});
		} catch {
			// The write already committed. Listener errors can contain private data.
		}
	}
}
