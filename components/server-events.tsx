"use client";

/**
 * THE NOTIFICATION CHANNEL'S CLIENT HALF (push-architecture slice 3,
 * 2026-10-02): ONE EventSource("/api/events") per open window, held for
 * the window's lifetime — the channel that retires the app's poll
 * lattice. Every server-initiated change arrives as a named SSE frame;
 * consumers respond by fetching truth (notify → fetch, the architecture's
 * whole trick — see src/core/events.ts and server/events-stream.ts).
 *
 * This file is the ONE place in the app that knows EventSource exists.
 * Auto-reconnect is EventSource's own — never fought, always exploited:
 * every (re)open fires the resync callbacks, so a reconnect heals with
 * one ordinary fetch per consumer (a dev-server restart self-heals here).
 *
 * Shape: the provider holds a hub (window-local fan-out — the client twin
 * of the server bus; per-window, NOT globalThis: each window's connection
 * is its own) and wires ONE source into it. The hooks are thin: latest-ref
 * callbacks (events fire between renders — never trust a stale closure)
 * plus hub membership for the component's lifetime.
 *
 * TEST SEAM: `connect` injects the source factory — the hub + wiring are
 * plain functions the tests drive directly (no React, no server); the
 * React glue is an adapter seam like lh:turn-state (untested by
 * precedent, components/session.ts).
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { IMPORT_SETTINGS_SECTIONS, SERVER_EVENT_TYPES, type ImportSettingsSection, type ServerEventType, type ServerEvents } from "@/src/core";
import { notifySettingsSaved } from "./settings-signal";

type Resync = {
	reason: "open" | "reconnect" | "import" | "refresh";
	sections: readonly ImportSettingsSection[];
};

/** The minimal source surface the provider consumes — EventSource behind
 *  this in production, fakes in tests. */
export interface NotifySource {
	close(): void;
	onOpen(cb: () => void): void;
	onEvent(name: string, cb: (data: string) => void): void;
	/** The channel dropped or could not (re)connect — the hook the
	 *  session-expiry probe rides on. Optional: a source with no error
	 *  surface (test fakes) simply never reports one. */
	onError?(cb: () => void): void;
}

export function openEventsChannel(): NotifySource {
	const es = new EventSource("/api/events");
	return {
		close: () => es.close(),
		onOpen: (cb) => {
			es.onopen = () => cb();
		},
		onEvent: (name, cb) => {
			es.addEventListener(name, (ev) => cb((ev as MessageEvent).data));
		},
		onError: (cb) => {
			es.onerror = () => cb();
		},
	};
}

// ── session expiry (hosted mode) ────────────────────────────────────────────

/** Fired (on window) when the server reports the session is gone. ONE
 *  listener — the provider's — turns it into a trip to the login route.
 *  Dispatched by the fetch guard below and by the SSE probe. */
export const SESSION_EXPIRED_EVENT = "lh:unauthenticated";

/** The gate's fixed 401 body (proxy.ts). Matched, not just the status, so a
 *  route's own domain 401 (a provider rejecting a key) is never mistaken
 *  for "you are signed out". */
const NOT_SIGNED_IN = "Not signed in";

/** Is this response the gate's "no session" verdict? Reads a CLONE — the
 *  caller's response body stays untouched and readable. */
export async function isSignedOutResponse(response: Response): Promise<boolean> {
	if (response.status !== 401) return false;
	try {
		const body = (await response.clone().json()) as { error?: unknown };
		return body?.error === NOT_SIGNED_IN;
	} catch {
		return false;
	}
}

/** Where a signed-out user is sent: the login route, remembering the
 *  current path so sign-in lands them back where they were. */
export function sessionExpiredLocation(pathname: string): string {
	return `/api/auth/login?returnTo=${encodeURIComponent(pathname || "/")}`;
}

/** True while the guard has announced expiry, so a burst of 401s produces
 *  ONE navigation. */
export interface SessionGuard {
	readonly redirecting: boolean;
}

export interface SessionGuardHandle {
	readonly guard: SessionGuard;
	/** Resolves once every response the guard has seen so far has been
	 *  inspected — the signal that an announcement would already have fired. */
	readonly inspected: Promise<void>;
	/** Restores the exact fetch that was intercepted. */
	uninstall(): void;
}

/** The ONE global interceptor (there is no shared fetch helper; ≈60 raw
 *  call sites). Wraps window.fetch: a gate 401 announces session expiry,
 *  every other response — including other 401s — is returned untouched
 *  (the original promise, so abort/streaming semantics are preserved). */
export function installSessionGuard(target: Window, fetchImpl: typeof fetch = target.fetch.bind(target)): SessionGuardHandle {
	const original = target.fetch;
	let announced = false;
	// Inspections in flight; `inspected` awaits a snapshot of this set.
	const pending = new Set<Promise<void>>();
	const announce = () => {
		if (announced) return;
		announced = true;
		target.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
	};
	const wrapped: typeof fetch = (input, init) => {
		const result = fetchImpl(input, init);
		const inspection = result.then(async (response) => {
			if (await isSignedOutResponse(response)) announce();
		}, () => undefined).then(() => {
			pending.delete(inspection);
		});
		pending.add(inspection);
		return result;
	};
	target.fetch = wrapped;
	return {
		guard: { get redirecting() { return announced; } },
		get inspected() {
			// Snapshot the CURRENT inspection set: resolves once everything
			// issued before this read has been inspected.
			return Promise.all([...pending]).then(() => undefined);
		},
		// Restore only if WE are still installed — never clobber a later wrapper's.
		uninstall: () => {
			if (target.fetch === wrapped) target.fetch = original;
		},
	};
}

/** Probe the session (EventSource cannot read a status): a gate 401 means
 *  the session really is gone. Any other answer — 200, 503 during an
 *  identity-provider outage, a network error — leaves the page alone, so a
 *  transient blip never signs anybody out. */
export async function probeSession(fetchImpl: typeof fetch = fetch): Promise<"signed-out" | "ok"> {
	try {
		const response = await fetchImpl("/api/auth/session", { cache: "no-store" });
		return (await isSignedOutResponse(response)) ? "signed-out" : "ok";
	} catch {
		return "ok";
	}
}

/** The per-window fan-out: typed subscriptions over one source. Listener
 *  errors are isolated per the bus's law (one bad consumer never breaks
 *  the window), and dispatch iterates a snapshot (an unsubscribe during
 *  dispatch is safe). */
export function createNotifyHub() {
	const byType = new Map<string, Set<(data: never) => void>>();
	const resyncs = new Set<(change: Resync) => void>();
	let opened = false;
	let revision = new AbortController();
	function resync(reason: Resync["reason"], sections: Resync["sections"] = IMPORT_SETTINGS_SECTIONS) {
		// A new cache identity even when no reader is currently mounted.
		revision.abort();
		revision = new AbortController();
		for (const cb of [...resyncs]) {
			try { cb({ reason, sections }); }
			catch (err) { console.error("[events] resync handler failed:", err); }
		}
	}
	return {
		subscribe<K extends ServerEventType>(type: K, cb: (payload: ServerEvents[K]) => void) {
			const set = byType.get(type) ?? new Set<(data: never) => void>();
			byType.set(type, set);
			const slot = cb as unknown as (data: never) => void;
			set.add(slot);
			return () => set.delete(slot);
		},
		/** A reconnect may have missed any changes. A live import can name
		 * the precise preferences to re-read. Neither replays any writes. */
		revision: () => revision.signal,
		onResync(cb: (change: Resync) => void) {
			resyncs.add(cb);
			return () => resyncs.delete(cb);
		},
		/** One named frame arrived: parse, fan out. Unparseable frames are
		 *  dropped loudly — the channel's payloads are tiny and schemaless,
		 *  a bad frame must never half-fire. */
		dispatch(name: string, raw: string) {
			const set = byType.get(name);
			if (!set && name !== "workspace-imported") return;
			let payload: unknown;
			try {
				payload = JSON.parse(raw);
			} catch (err) {
				console.error(`[events] unparseable frame for ${name}:`, err);
				return;
			}
			if (name === "workspace-imported") {
				if (!payload || typeof payload !== "object" || !("sections" in payload)) return;
				const names = payload.sections;
				if (!Array.isArray(names)) return;
				const sections = IMPORT_SETTINGS_SECTIONS.filter(section => names.includes(section));
				payload = { sections };
				resync("import", sections);
			}
			if (!set) return;
			for (const cb of [...set]) {
				try {
					(cb as unknown as (data: unknown) => void)(payload);
				} catch (err) {
					console.error(`[events] ${name} handler failed:`, err);
				}
			}
		},
		fireOpen() {
			const reason = opened ? "reconnect" : "open";
			opened = true;
			resync(reason);
		},
		refresh() {
			resync("refresh");
		},
	};
}

/** Wire one source into a hub — the provider's ENTIRE effect body, factored
 *  out so the wiring is testable without React. Returns the disconnect. */
export function wireSource(source: NotifySource, hub: ReturnType<typeof createNotifyHub>, onChannelError?: () => void): () => void {
	for (const name of SERVER_EVENT_TYPES) source.onEvent(name, (raw) => hub.dispatch(name, raw));
	source.onOpen(() => hub.fireOpen());
	source.onError?.(() => onChannelError?.());
	return () => source.close();
}

// ── the React glue ──────────────────────────────────────────────────────────

const EventsContext = createContext<ReturnType<typeof createNotifyHub> | null>(null);

/** Transport adapters may also be mounted in isolation with an injected bridge. */
export function useNotifyHub() { return useContext(EventsContext); }

export function ServerEventsProvider({ children, connect }: { children: ReactNode; connect?: () => NotifySource }) {
	const hub = useMemo(() => createNotifyHub(), []);
	useEffect(() => {
		// Hosted mode: a dropped channel may mean the session expired. Probe
		// rather than assume — EventSource also errors while reconnecting and
		// during a server restart, and neither should sign anybody out.
		let probing = false;
		const onChannelError = () => {
			if (probing) return;
			probing = true;
			void probeSession().then((state) => {
				probing = false;
				if (state === "signed-out") window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
			});
		};
		const stopSettings = hub.onResync(({ sections }) => {
			for (const section of sections) notifySettingsSaved(section);
		});
		const disconnect = wireSource((connect ?? openEventsChannel)(), hub, onChannelError);
		// One interceptor per window: fetch 401s and the probe share this event.
		const sessionGuard = installSessionGuard(window);
		const onExpired = () => {
			window.location.assign(sessionExpiredLocation(window.location.pathname));
		};
		window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
		return () => {
			disconnect();
			stopSettings();
			window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
			sessionGuard.uninstall();
		};
	}, [hub, connect]);
	return <EventsContext.Provider value={hub}>{children}<ImportNotice /></EventsContext.Provider>;
}

function ImportNotice() {
	const hub = useNotifyHub();
	const [visible, setVisible] = useState(false);
	useServerEvent("workspace-imported", () => setVisible(true));
	if (!visible) return null;
	return <div role="status" className="fixed right-4 bottom-4 z-50 flex max-w-[calc(100vw-2rem)] flex-wrap items-center gap-3 rounded-lg border bg-popover px-4 py-3 text-sm shadow-lg">
		Workspace imported.
		<button type="button" className="rounded-md bg-accent px-3 py-1.5" onClick={() => { hub?.refresh(); setVisible(false); }}>Refresh</button>
		<button type="button" className="text-muted-foreground hover:text-foreground" onClick={() => setVisible(false)}>Dismiss</button>
	</div>;
}

/** Subscribe to one event type for this component's lifetime. The callback
 *  is a latest-ref: pass inline closures freely — the freshest render's
 *  closure runs, so state captured at the last completed render is safe to
 *  read (the provider re-stores it every render). */
export function useServerEvent<K extends ServerEventType>(type: K, cb: (payload: ServerEvents[K]) => void): void {
	const hub = useContext(EventsContext);
	if (!hub) throw new Error("useServerEvent requires <ServerEventsProvider>");
	const cbRef = useRef(cb);
	cbRef.current = cb;
	useEffect(() => {
		const off = hub.subscribe(type, (payload) => cbRef.current(payload));
		return () => {
			off();
		};
	}, [hub, type]);
}

/** Refresh in place on import, explicit refresh and (re)connect. Standalone
 * controls outside the app shell still use their own mount reads. */
export function useServerResync(cb: (change: Resync) => void): void {
	const hub = useContext(EventsContext);
	const cbRef = useRef(cb);
	cbRef.current = cb;
	useEffect(() => {
		if (!hub) return;
		const off = hub.onResync(change => cbRef.current(change));
		return () => {
			off();
		};
	}, [hub]);
}
