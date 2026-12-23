/**
 * Live app notifications for turn, job, record and availability changes.
 * Consumers fetch authoritative state after a notification and refetch on
 * reconnect; notifications are not a durable replay log. The plugin-message
 * channel additionally carries plugin-scoped JSON data, with the same
 * live-only delivery limitation.
 */

/** Only names of portable preferences cross the notification channel. */
export const IMPORT_SETTINGS_SECTIONS = ["appearance", "dictation", "graph", "compaction", "models", "agent"] as const;
export type ImportSettingsSection = typeof IMPORT_SETTINGS_SECTIONS[number];

/** The core event vocabulary plus the namespaced plugin extension channel. */
export interface ServerEvents {
	/** A native conversation turn began server-side, including sends, wake
	 * turns and turns initiated from another window. */
	"turn-started": { chatId: string };
	/** A turn settled after turn persistence. Refetch the saved record; this
	 * does not mean asynchronous extraction or background work has completed. */
	"turn-settled": { chatId: string };
	/** A job record changed (dispatch, progress, settle, abort, recovery).
	 *  chatId when known — consumers that own one chat filter on it. */
	"jobs-changed": { chatId?: string };
	/** An extraction run changed phase (activity dock). */
	"activity-changed": Record<string, never>;
	/** The session list changed (create, delete, title). */
	"chats-changed": Record<string, never>;
	/** Source inventory, display names, or organizational folders changed. */
	"sources-changed": Record<string, never>;
	/** A committed workspace import. Re-read durable state, never reload the window. */
	"workspace-imported": { sections: ImportSettingsSection[]; sync?: true };
	/** Local link status or invitations changed. Fetch the owner's current controls. */
	"session-sync-changed": Record<string, never>;
	/** Web subscription state changed. No account or credential data on the bus. */
	"subscriptions-changed": Record<string, never>;
	/** A chat's record changed WITHOUT a turn (the silent dismissal write).
	 *  Same notify-then-fetch contract as the turn events: open views of
	 *  the chat refetch and adopt the durable record. */
	"record-changed": { chatId: string };
	/** Context compaction started or finished for this chat. While running is
	 * true, the server gates model interaction and the client disables related
	 * composer/dock submission. This is live state, not a persisted marker. */
	"compaction-changed": { chatId: string; running: boolean };
	/** A side conversation changed. Notify-then-fetch: open views refetch
	 *  GET /api/chats/:id/side-chats. Closing never deletes it. */
	"side-chats-changed": { chatId: string };
	/** Plugin availability/lifecycle changed; refetch installed packages.
	 * Explicit false fences community execution before any refetch. */
	"plugins-changed": { communityEnabled?: boolean };
	/** Live-only, plugin-scoped notifications. Reconnect requires snapshot resync. */
	"plugin-message": { pluginId: string; topic: string; data?: unknown };
}

export type ServerEventType = keyof ServerEvents;

/** The vocabulary's runtime names — the client wires one listener per
 *  name (types are erased; this list is the single source of truth for
 *  what the SSE channel can carry). */
export const SERVER_EVENT_TYPES = [
	"turn-started",
	"turn-settled",
	"jobs-changed",
	"activity-changed",
	"chats-changed",
	"sources-changed",
	"workspace-imported",
	"session-sync-changed",
	"subscriptions-changed",
	"record-changed",
	"compaction-changed",
	"side-chats-changed",
	"plugins-changed",
	"plugin-message",
] as const satisfies readonly ServerEventType[];

/** One notification: distribute over the vocabulary so narrowing `type`
 * actually narrows its payload (including plugin-scoped messages). */
export type ServerEvent<K extends ServerEventType = ServerEventType> = {
	[T in K]: { type: T } & ServerEvents[T];
}[K];

export type ServerEventListener = (event: ServerEvent) => void;
/**
 * THE RUNTIME BUS lives in src/core/event-bus.ts (hosted multi-user wave):
 * emit/subscribe now read the per-user scope, which needs node:async_hooks —
 * and THIS file is re-exported by the browser-facing core barrel, so it must
 * stay free of Node builtins. The vocabulary above is shared by both sides.
 */
