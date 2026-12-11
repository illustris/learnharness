/** Live metadata only. Never read task history to render the activity feed. */
import type { PluginWorkerActivityMetadata } from "../agent/plugin-workers.ts";
import { scopedId, scopedUserTag } from "../core/user-context.ts";
import { emit } from "../core/event-bus.ts";

export interface PluginWorkerActivity extends Omit<PluginWorkerActivityMetadata, "id" | "status"> {
	status: "queued" | "running";
	/** Opaque activity/abort identity, not a chat or a durable job. */
	id: string;
	taskId: string;
	pluginId: string;
	title: string;
}
interface Activation {
	rows: Map<string, PluginWorkerActivity>;
	cancel(taskId: string): void;
	cleanup(): void;
	/** The user this activation belongs to; undefined outside a scope. */
	owner?: string;
}
interface ActivityGlobal { __lhPluginWorkerActivity?: Map<string, Activation> }
function registry(): Map<string, Activation> {
	const global = globalThis as typeof globalThis & ActivityGlobal;
	return global.__lhPluginWorkerActivity ??= new Map();
}

/** One registration per activation. Old signals/callbacks cannot erase a replacement. */
export function registerPluginWorkerActivity(deps: {
	pluginId: string;
	pluginName: string;
	signal: AbortSignal;
	cancel(taskId: string): void;
}): (metadata: PluginWorkerActivityMetadata) => void {
	const entries = registry();
	// One activation per user per plugin: without the per-user key a second
	// user starting the SAME plugin would evict the first user's live rows.
	const key = scopedId(deps.pluginId);
	entries.get(key)?.cleanup();
	const activation: Activation = { rows: new Map(), cancel: deps.cancel, cleanup, owner: scopedUserTag() };
	function cleanup() {
		deps.signal.removeEventListener("abort", cleanup);
		if (entries.get(key) !== activation) return;
		entries.delete(key);
		if (activation.rows.size) { activation.rows.clear(); emit("activity-changed", {}); }
	}
	if (!deps.signal.aborted) {
		entries.set(key, activation);
		deps.signal.addEventListener("abort", cleanup, { once: true });
	}
	return metadata => {
		if (deps.signal.aborted || entries.get(key) !== activation) return;
		if (metadata.status !== "queued" && metadata.status !== "running") {
			if (activation.rows.delete(metadata.id)) emit("activity-changed", {});
			return;
		}
		const row: PluginWorkerActivity = {
			...structuredClone(metadata), status: metadata.status, id: `${deps.pluginId}:${metadata.id}`,
			taskId: metadata.id, pluginId: deps.pluginId,
			title: `${deps.pluginName} · ${metadata.definitionId}`,
		};
		activation.rows.set(metadata.id, row);
		emit("activity-changed", {});
	};
}

/** Read-only projection of the CALLING USER's active services; no filesystem
 *  or task subscriptions. An activation with no owner (made outside any
 *  scope) is visible outside a scope — the single-user behavior. */
export function pluginWorkerActivities(): PluginWorkerActivity[] {
	const mine = scopedUserTag();
	return [...registry().values()]
		.filter((activation) => mine === undefined || activation.owner === undefined || activation.owner === mine)
		.flatMap(activation => [...activation.rows.values()].map(row => structuredClone(row)));
}

/** Only the currently active service may receive END. Storage/cancellation errors propagate.
 *  `id` is the WIRE id `<pluginId>:<taskId>` (always bare); the registry key is
 *  per user, so the plugin part is scoped here — one user can never abort
 *  another user's task of the same plugin. */
export function abortPluginWorkerActivity(id: string): boolean {
	const separator = id.indexOf(":");
	if (separator < 1) return false;
	const activation = registry().get(scopedId(id.slice(0, separator)));
	const taskId = id.slice(separator + 1);
	if (!activation?.rows.has(taskId)) return false;
	activation.cancel(taskId);
	return true;
}
