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
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { checkWorkspace, signedOutBody, watchSessionActivity, workspaceRequest } from "./session-auth";
import { isDictationActive } from "./dictation-state";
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

export function openEventsChannel(workspace?: string): NotifySource {
	// EventSource cannot set the workspace header on reconnect.
	const es = new EventSource(workspace ? `/api/events?workspace=${encodeURIComponent(workspace)}` : "/api/events");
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

/** Both fetch and the event stream can pause the current lesson. */
export const SESSION_EXPIRED_EVENT = "lh:unauthenticated";

/** Is this response the gate's "no session" verdict? Reads a CLONE — the
 *  caller's response body stays untouched and readable. */
export async function isSignedOutResponse(response: Response): Promise<boolean> {
	if (response.status !== 401) return false;
	try {
		return signedOutBody(response.status, await response.clone().text());
	} catch {
		return false;
	}
}

/** A normal page or the dedicated popup completion endpoint. */
export function sessionExpiredLocation(pathname: string): string {
	return `/api/auth/login?returnTo=${encodeURIComponent(pathname || "/")}`;
}

export interface SessionGuardHandle {
	readonly pendingWrite: boolean;
	/** Ignore late responses from before the successful sign-in. */
	reset(): void;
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
export function installSessionGuard(target: Window, fetchImpl: typeof fetch = target.fetch.bind(target), workspace?: string): SessionGuardHandle {
	const original = target.fetch;
	let announced = false;
	let generation = 0;
	let writes = 0;
	// Inspections in flight; `inspected` awaits a snapshot of this set.
	const pending = new Set<Promise<void>>();
	const announce = () => {
		if (announced) return;
		announced = true;
		target.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
	};
	const wrapped: typeof fetch = (input, init) => {
		const revision = generation;
		const request = workspace ? workspaceRequest(input, init, target.location.origin, workspace) : init;
		const result = fetchImpl(input, request);
		if (workspace && request === init) return result;
		const method = init?.method ?? (input instanceof Request ? input.method : "GET");
		const write = !/^(GET|HEAD|OPTIONS)$/i.test(method);
		if (write) writes++;
		const inspection = result.then(async (response) => {
			if (await isSignedOutResponse(response) && revision === generation) announce();
		}, () => undefined).then(() => {
			if (write) writes--;
			pending.delete(inspection);
		});
		pending.add(inspection);
		return result;
	};
	target.fetch = wrapped;
	return {
		get pendingWrite() { return writes !== 0; },
		reset() { generation++; announced = false; },
		get inspected() {
			// Snapshot the CURRENT inspection set: resolves once everything
			// issued before this read has been inspected.
			return Promise.all([...pending]).then(() => undefined);
		},
		// Restore only if WE are still installed — never clobber a later wrapper's.
		uninstall: () => {
			generation++;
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

interface LessonRecovery {
	pause(): void;
	recover(signal: AbortSignal): Promise<boolean>;
}

/** The per-window fan-out: typed subscriptions over one source. Listener
 *  errors are isolated per the bus's law (one bad consumer never breaks
 *  the window), and dispatch iterates a snapshot (an unsubscribe during
 *  dispatch is safe). */
export function createNotifyHub() {
	const byType = new Map<string, Set<(data: never) => void>>();
	const resyncs = new Set<(change: Resync) => void>();
	const lessons = new Set<LessonRecovery>();
	const drafts = new Set<() => boolean>();
	let paused = false;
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
		onDraftCheck(check: () => boolean) {
			drafts.add(check);
			return () => { drafts.delete(check); };
		},
		hasDraft() {
			for (const check of drafts) if (check()) return true;
			return false;
		},
		onSignInRequired(lesson: LessonRecovery) {
			lessons.add(lesson);
			if (paused) lesson.pause();
			return () => { lessons.delete(lesson); };
		},
		pause() {
			if (paused) return;
			paused = true;
			for (const lesson of lessons) lesson.pause();
		},
		async recover(signal: AbortSignal) {
			for (const lesson of lessons) {
				if (!await lesson.recover(signal)) return false;
			}
			if (signal.aborted) return false;
			paused = false;
			return true;
		},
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
				payload = "sync" in payload && payload.sync === true ? { sections, sync: true } : { sections };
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

/** Ask the mounted editors at expiry, not at render or on every keystroke. */
export function useUnsavedWork(check: () => boolean) {
	const hub = useNotifyHub();
	useLayoutEffect(() => hub?.onDraftCheck(check), [hub, check]);
}

type RecoveryResult = "signed-out" | "different" | "unavailable" | "unsynced" | "confirmed";
type Recovery = () => Promise<RecoveryResult>;
const RecoveryContext = createContext<Recovery | null>(null);
export function useSessionRecovery() { return useContext(RecoveryContext); }

export function ServerEventsProvider({ children, connect, workspace }: { children: ReactNode; connect?: () => NotifySource; workspace?: string }) {
	const hub = useMemo(() => createNotifyHub(), []);
	const [recovery, setRecovery] = useState<Recovery | null>(null);
	// Install before the children's mount reads. The original fetch is used
	// only to check which account signed in, never for reading a lesson.
	useLayoutEffect(() => {
		if (!workspace) return;
		const original = window.fetch.bind(window);
		const guard = installSessionGuard(window, original, workspace);
		const lifetime = new AbortController();
		let expired = false;
		let keepPage = false;
		let showingDialog = false;
		let checking: Promise<RecoveryResult> | undefined;
		const verify = async (): Promise<RecoveryResult> => {
			const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(20_000)]);
			const account = await checkWorkspace(original, workspace, signal);
			if (account !== "confirmed") return account;
			if (signal.aborted || !await hub.recover(signal)) return "unsynced";
			expired = showingDialog = false;
			guard.reset();
			setRecovery(null);
			return "confirmed";
		};
		const check = () => checking ??= verify().finally(() => { checking = undefined; });
		const needsPage = () => {
			try {
				return hub.hasDraft() || isDictationActive() || !!document.querySelector('[role="dialog"], [data-plugin-view-scroll]') ||
					Array.from(document.querySelectorAll<HTMLInputElement>('input[type="file"]')).some(input => input.files?.length) ||
					new URLSearchParams(window.location.search).has("prompt");
			} catch { return true; } // An unavailable editor cannot certify a clean page.
		};
		const recoverOrRedirect = async () => {
			if (showingDialog || !document.hasFocus() || document.visibilityState !== "visible") return;
			const result = await check();
			if (!expired || showingDialog || lifetime.signal.aborted || !document.hasFocus() || document.visibilityState !== "visible") return;
			// Recheck at the last possible moment: the learner could have
			// started editing while the account request was in flight.
			if (result === "signed-out" && !keepPage && !guard.pendingWrite && !needsPage()) {
				const { pathname, search, hash } = window.location;
				window.location.replace(sessionExpiredLocation(pathname + search + hash));
				return;
			}
			showingDialog = true;
			setRecovery(() => check);
		};
		const onExpired = () => {
			if (expired) return;
			expired = true;
			keepPage = guard.pendingWrite || needsPage();
			hub.pause();
			void recoverOrRedirect();
		};
		window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
		const stopActivity = watchSessionActivity(window, async () => {
			if (expired) return recoverOrRedirect();
			await probeSession((url, init) => window.fetch(url, {
				...init, headers: { "x-lh-active": "1" }, signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]),
			}));
		});
		return () => {
			stopActivity();
			lifetime.abort();
			window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
			guard.uninstall();
		};
	}, [hub, workspace]);
	useEffect(() => {
		// A 401 permanently closes EventSource. Recreate it after recovery;
		// its open event refreshes subscribers without replaying any writes.
		if (recovery) return;
		let probing = false;
		const onChannelError = () => {
			if (!workspace || probing) return;
			probing = true;
			// The guarded fetch owns expiry detection for probes too.
			void probeSession().finally(() => { probing = false; });
		};
		const stopSettings = hub.onResync(({ sections }) => {
			for (const section of sections) notifySettingsSaved(section);
		});
		const disconnect = wireSource(connect ? connect() : openEventsChannel(workspace), hub, onChannelError);
		return () => {
			disconnect();
			stopSettings();
		};
	}, [hub, connect, workspace, recovery]);
	return <EventsContext.Provider value={hub}><RecoveryContext.Provider value={recovery}>{children}</RecoveryContext.Provider><ImportNotice /></EventsContext.Provider>;
}

function ImportNotice() {
	const hub = useNotifyHub();
	const [visible, setVisible] = useState(false);
	useServerEvent("workspace-imported", ({ sync }) => { if (!sync) setVisible(true); });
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
