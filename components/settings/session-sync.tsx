"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ChatListItem, SyncDirection, SyncPeerStatus, SyncShareStatus, SyncStatus } from "@/src/core";
import { useNotifyHub, useServerResync } from "../server-events.tsx";
import { SessionPicker } from "./session-picker.tsx";

const api = "/api/session-sync/peers";
const button = "rounded-sm border border-border px-3 py-1.5 text-xs font-ui hover:bg-muted disabled:opacity-50 disabled:cursor-not-allowed";
const input = "w-full min-w-0 rounded-sm border border-border bg-background p-2 text-xs";
const row = "flex flex-wrap items-center gap-2";
const hostLabels = { push: "Receive", pull: "Send", both: "Both" };
const connectorLabels = { push: "Push", pull: "Pull", both: "Both" };
const directions: SyncDirection[] = ["push", "pull", "both"];
const conflict = "Sync stopped — resolve using Learning data export/import, then share again.";

type Command =
	| { op: "issue"; name: string; allow: SyncDirection }
	| { op: "connect"; name: string; origin: string; token: string }
	| { op: "automatic"; peerId: string; automatic: SyncDirection | "off" }
	| { op: "autoOffer"; peerId: string; enabled: boolean }
	| { op: "autoAccept"; peerId: string; autoAccept: SyncPeerStatus["autoAccept"] }
	| { op: "run"; peerId: string; direction: SyncDirection }
	| { op: "remove"; peerId: string }
	| { op: "offer"; peerId: string; chatIds: string[] }
	| { op: "accept"; peerId: string; offerId: string; present: boolean }
	| { op: "stop"; peerId: string; offerId: string };

type Controls = { busy: boolean; send: (command: Command) => Promise<boolean> };
type SyncResponse = SyncStatus | { error: string };

// Only the control resource returns safe diagnostics. Never display native fetch or parser errors.
async function request(signal: AbortSignal | undefined, command?: Command): Promise<SyncResponse> {
	try {
		const response = await fetch(api, {
			cache: "no-store", signal,
			...(command && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(command) }),
		});
		const data = await response.json();
		return response.ok ? data : { error: data.error ?? "Session sync request failed." };
	} catch {
		return { error: "Session sync is unavailable. Try refreshing." };
	}
}
async function sessions(signal: AbortSignal): Promise<ChatListItem[]> {
	const response = await fetch("/api/chats", { cache: "no-store", signal });
	if (!response.ok) throw new Error();
	return (await response.json()).chats;
}

function Pairing({ canHost, busy, send }: Controls & { canHost: boolean }) {
	const [name, setName] = useState("");
	const [allow, setAllow] = useState<SyncDirection>("both");
	const [origin, setOrigin] = useState("");
	const [token, setToken] = useState("");
	const disabled = busy || !name.trim();
	async function pair(op: "issue" | "connect") {
		const link = name.trim();
		const command: Command = op === "issue" ? { op, name: link, allow } : { op, name: link, origin: origin.trim(), token: token.trim() };
		setToken("");
		if (await send(command)) { setName(""); setOrigin(""); }
	}
	return <fieldset className="min-w-0 space-y-2" disabled={busy}>
		<legend className="font-medium">Add a link</legend>
		<label className="block">Link name
			<input className={input} type="text" aria-label="Link name" maxLength={80} value={name} onInput={e => setName(e.currentTarget.value)} />
		</label>
		{canHost && <div className={row}>
			<label className={row}>Host permissions
				<select aria-label="Grant direction" className="rounded-sm border border-border bg-background p-1.5" value={allow} onChange={e => setAllow(e.target.value as SyncDirection)}>
					{directions.map(value => <option key={value} value={value}>{hostLabels[value]}</option>)}
				</select>
			</label>
			<button type="button" className={button} disabled={disabled} onClick={() => void pair("issue")}>Create token</button>
		</div>}
		<p className="text-muted-foreground">{canHost && "Or connect to another host. "}Use a trusted public HTTPS origin. Automatic sync sends or receives saved changes within seconds when both sides are available. Active sessions sync after work finishes.</p>
		<div className="flex flex-wrap items-end gap-2">
			<label className="min-w-0 flex-[1_1_12rem]">HTTPS origin
				<input className={input} type="url" aria-label="HTTPS origin" placeholder="https://host.example" value={origin} onInput={e => setOrigin(e.currentTarget.value)} />
			</label>
			<label className="min-w-0 flex-[1_1_9rem]">Sync token
				<input className={input} type="password" aria-label="Sync token" autoComplete="off" spellCheck={false} value={token} onInput={e => setToken(e.currentTarget.value)} />
			</label>
			<button type="button" className={button} disabled={disabled || !origin.trim() || !token.trim()} onClick={() => void pair("connect")}>Connect</button>
		</div>
	</fieldset>;
}

function Share({ peer, share, busy, send }: Controls & { peer: SyncPeerStatus; share: SyncShareStatus }) {
	const [confirmed, setConfirmed] = useState(false);
	const { title, offerId, state, present } = share;
	const incoming = state === "offered" && share.source !== peer.role;
	const linked = state === "accepted";
	return <li className="space-y-2 rounded-md border border-border p-2">
		<p><strong>{linked ? "Linked" : incoming ? "Incoming invitation" : state === "conflict" ? "Conflict" : "Pending"}</strong> · <bdi>{title}</bdi></p>
		{incoming && (present ? <label className="flex items-start gap-2">
			<input type="checkbox" className="mt-0.5" checked={confirmed} disabled={busy} onChange={() => setConfirmed(!confirmed)} />
			I agree to link the existing local copy. Its contents and changes may sync back to the other workspace.
		</label> : <p>No local copy. Accept to receive this session.</p>)}
		{linked && !present && <p>Waiting for the first copy.</p>}
		{state === "conflict" ? <p role="alert" className="text-error">{conflict}</p> : <div className={row}>
			{incoming && <button type="button" className={button} disabled={busy || (present && !confirmed)} onClick={() => void send({ op: "accept", peerId: peer.id, offerId, present })}>Accept</button>}
			<button type="button" className={button} disabled={busy} onClick={() => void send({ op: "stop", peerId: peer.id, offerId })}>{linked ? "Stop sharing" : incoming ? "Decline" : "Withdraw"}</button>
		</div>}
		{share.lastError && <p role="alert" className="text-error">Session error: {share.lastError}</p>}
	</li>;
}

function Link({ peer, chats, busy, send }: Controls & { peer: SyncPeerStatus; chats: ChatListItem[] }) {
	const [selected, choose] = useState(() => new Set<string>());
	const offerHelp = useId();
	const acceptHelp = useId();
	const host = peer.role === "host";
	const allowed = peer.allow === "both" ? directions : [peer.allow];
	const canOffer = allowed.includes(host ? "pull" : "push");
	const canAccept = allowed.includes(host ? "push" : "pull");
	const autoAccept = peer.autoAccept === "new" || peer.autoAccept === "all";
	const available = useMemo(() => {
		if (!canOffer) return [];
		const shared = new Set<string>();
		for (const item of peer.shares) if (item.state === "offered" || item.state === "accepted") shared.add(item.chatId);
		return chats.filter(chat => !shared.has(chat.id));
	}, [canOffer, chats, peer.shares]);
	// Keep the draft across refreshes, but never submit a hidden, no-longer-eligible ID.
	const stale = selected.size > 0 && available.reduce((n, chat) => n + Number(selected.has(chat.id)), 0) !== selected.size;
	async function offer() {
		if (await send({ op: "offer", peerId: peer.id, chatIds: [...selected] })) choose(new Set());
	}
	async function autoOffer(enabled: boolean) {
		if (await send({ op: "autoOffer", peerId: peer.id, enabled }) && enabled) choose(new Set());
	}
	function setAutoAccept(mode: SyncPeerStatus["autoAccept"]) {
		void send({ op: "autoAccept", peerId: peer.id, autoAccept: mode });
	}
	// Ended shares stay on record. Once a session is offered again, its newer row replaces the old conflict.
	const latest = new Map(peer.shares.map(share => [share.chatId, share.offerId]));
	const shown = peer.shares.filter(({ state, chatId, offerId }) => state !== "stopped" && (state !== "conflict" || latest.get(chatId) === offerId));
	const result = peer.lastResult;
	const reconnect = !host && ["peer_unauthorized", "origin_mismatch", "forbidden"].includes(peer.lastError ?? "");
	return <div className="min-w-0 space-y-3">
		<p>{host ? "Host" : "Connector"} · Grant: {(host ? hostLabels : connectorLabels)[peer.allow]}{peer.origin && <> · <bdi>{peer.origin}</bdi></>}</p>
		{host ? <p className="text-muted-foreground">The connector must be running to exchange invitations and saved changes.</p> : <>
			<label className={row}>Automatic sync
				<select aria-label="Automatic sync" className="rounded-sm border border-border bg-background p-1.5" value={peer.automatic ?? "off"} disabled={busy || reconnect}
					onChange={e => void send({ op: "automatic", peerId: peer.id, automatic: e.target.value as SyncDirection | "off" })}>
					<option value="off">Off</option>
					{allowed.map(value => <option key={value} value={value}>{connectorLabels[value]}</option>)}
				</select>
			</label>
			<p className="text-muted-foreground">Off is manual only. Automatic sync also checks every 5 minutes to catch missed changes or updates from older hosts.</p>
			<div className={row}>
				{allowed.map(direction => <button type="button" key={direction} className={button} disabled={busy || peer.running || reconnect}
					onClick={() => void send({ op: "run", peerId: peer.id, direction })}>{direction === "both" ? "Sync both ways" : connectorLabels[direction]}</button>)}
			</div>
		</>}
		{(peer.running || peer.lastRunAt || result) && <p role="status">
			{peer.running && "Sync running. "}
			{peer.lastRunAt && <>Last run: <time dateTime={peer.lastRunAt}>{new Date(peer.lastRunAt).toLocaleString()}</time>. </>}
			{result && <>{result.pushed} pushed, {result.pulled} pulled, {result.unchanged} unchanged, {result.conflicts} conflicts, {result.failed} failed.</>}
		</p>}
		{peer.lastError && <p role="alert" className="text-error">Sync error: {peer.lastError}.{reconnect && " Disconnect and reconnect with a new token."}</p>}
		{canOffer && <div className="space-y-1">
			<label className="flex items-center gap-2 font-medium">
				<input type="checkbox" checked={peer.autoOffer} disabled={busy || (reconnect && !peer.autoOffer)} aria-describedby={offerHelp}
					onChange={e => void autoOffer(e.currentTarget.checked)} />
				Automatically offer all sessions
			</label>
			<p id={offerHelp} className="text-muted-foreground">
				Offer existing and new sessions to <bdi>{peer.name}</bdi> at the next sync, including imports from other links. Each offer still needs acceptance.
				{peer.autoOffer && " Stopped or declined sessions stay excluded. Turning this off keeps pending offers and linked sessions."}
			</p>
		</div>}
		{canAccept && <div className="space-y-1">
			<label className="flex items-center gap-2 font-medium">
				<input type="checkbox" checked={autoAccept} disabled={busy || (reconnect && !autoAccept)} aria-describedby={acceptHelp}
					onChange={e => setAutoAccept(e.currentTarget.checked ? "new" : "off")} />
				Automatically accept sessions
			</label>
			<p id={acceptHelp} className="text-muted-foreground">
				Accept pending and future invitations from <bdi>{peer.name}</bdi> without asking. Only enable this for a trusted peer.
				{autoAccept && " Previously stopped, declined or conflicted sessions still need approval. Turning this off keeps linked sessions."}
			</p>
			{autoAccept && <label className="flex items-start gap-2 pl-5">
				<input type="checkbox" className="mt-0.5" checked={peer.autoAccept === "all"} disabled={busy || (reconnect && peer.autoAccept !== "all")}
					onChange={e => setAutoAccept(e.currentTarget.checked ? "all" : "new")} />
				<span>Also link matching local copies{canOffer ? ". Their contents and changes may sync back to this peer." : "."}</span>
			</label>}
		</div>}
		<ul className="max-h-72 space-y-2 overflow-y-auto empty:hidden">
			{shown.map(share => <Share key={`${share.offerId}:${share.present}`} peer={peer} share={share} busy={busy} send={send} />)}
		</ul>
		{peer.shares.some(s => s.state === "accepted") && <p className="text-muted-foreground">Imported pending work stays paused. Open the session to resume it.</p>}
		{canOffer && (!peer.autoOffer || available.length > 0) && <div className="space-y-2">
			<SessionPicker chats={available} selected={selected} choose={choose} disabled={busy} allowSelectAll={false} label="Search sessions to share" />
			{stale && <p role="alert" className="text-error">A selected session is no longer available. Clear selection and choose again.</p>}
			<button type="button" className={button} disabled={busy || !selected.size || stale} onClick={() => void offer()}>Offer selected</button>
		</div>}
		<div className={`${row} border-t border-border pt-2`}>
			<button type="button" className={button} disabled={busy} onClick={() => void send({ op: "remove", peerId: peer.id })}>{host ? "Revoke token" : "Disconnect"}</button>
			{!host && <p className="text-muted-foreground">Disconnecting removes the token here. Revoke it on the host too.</p>}
		</div>
	</div>;
}

function SyncPanel() {
	const hub = useNotifyHub();
	const [status, setStatus] = useState<Pick<SyncStatus, "canHost" | "peers">>();
	const [chats, setChats] = useState<ChatListItem[] | null>([]);
	const [active, setActive] = useState<string>();
	const [issued, setIssued] = useState<{ id: string; token: string }>();
	const [saving, setSaving] = useState<Command["op"]>();
	const [loading, setLoading] = useState(false);
	const [readError, setReadError] = useState("");
	const [error, setError] = useState("");
	const reading = useRef<AbortController | null>(null);
	const writing = useRef<Promise<SyncResponse> | null>(null);
	const delayed = useRef<number | undefined>(undefined);
	const queued = useRef(false);
	const peer = status?.peers.find(p => p.id === active) ?? status?.peers[0];
	const busy = !!saving;

	const display = useCallback(({ canHost, peers }: SyncStatus) => {
		// Never keep the one-time token in a status snapshot.
		setStatus({ canHost, peers });
		setActive(current => peers.some(p => p.id === current) ? current : peers[0]?.id);
		setIssued(current => current && peers.some(p => p.id === current.id) ? current : undefined);
		setReadError("");
	}, []);
	const refresh = useCallback(async function refresh(mode: "manual" | "poll" | "sessions" | "event" = "manual") {
		if (document.hidden || document.visibilityState === "hidden") return;
		if (mode === "event") {
			if (queued.current || delayed.current !== undefined) return;
			delayed.current = window.setTimeout(() => {
				delayed.current = undefined;
				void refresh("poll");
			}, 150);
			return;
		}
		if (writing.current || (mode !== "manual" && reading.current)) {
			queued.current = true;
			return;
		}
		// A fresh read (including a manual refresh or peer switch) covers all prior events.
		clearTimeout(delayed.current);
		delayed.current = undefined;
		queued.current = false;
		reading.current?.abort();
		const task = new AbortController();
		reading.current = task;
		if (mode === "manual") setLoading(true);
		// Link controls, especially revocation, need not wait for the session list.
		const links = mode !== "sessions" && request(task.signal).then(next => {
			if (task.signal.aborted) return;
			if ("error" in next) setReadError(next.error);
			else display(next);
		});
		const list = sessions(task.signal).catch(() => null).then(items => {
			if (!task.signal.aborted) setChats(items);
		});
		await Promise.all([links, list]);
		if (task.signal.aborted) return;
		reading.current = null;
		setLoading(false);
		if (queued.current) void refresh("poll");
	}, [display]);
	useServerResync(() => { void refresh("event"); });
	useEffect(() => {
		const off = hub?.subscribe("session-sync-changed", () => { void refresh("event"); });
		return () => { off?.(); };
	}, [hub, refresh]);
	useEffect(() => {
		function poll() { void refresh("poll"); }
		void refresh();
		const timer = setInterval(poll, 15_000);
		document.addEventListener("visibilitychange", poll);
		return () => {
			clearInterval(timer);
			clearTimeout(delayed.current);
			document.removeEventListener("visibilitychange", poll);
			reading.current?.abort();
			// Leave a submitted command running, but detach its result from this panel.
			writing.current = null;
		};
	}, [refresh]);

	async function send(command: Command) {
		if (writing.current) return false;
		const interruptedRead = !!reading.current;
		reading.current?.abort();
		reading.current = null;
		const task = request(undefined, command);
		writing.current = task;
		setLoading(false); setSaving(command.op); setError("");
		const next = await task;
		if (writing.current !== task) return false;
		writing.current = null;
		setSaving(undefined);
		if ("error" in next) {
			setError(next.error);
			// A stale invitation or failed run can still change the local status.
			void refresh("poll");
			return false;
		}
		if (command.op === "run" && next.result) {
			const target = next.peers.find(p => p.id === command.peerId);
			if (target) target.lastResult = next.result;
		}
		display(next);
		if (command.op === "issue" || command.op === "connect") {
			const role = command.op === "issue" ? "host" : "connector";
			const added = next.peers.findLast(p => p.role === role && p.name === command.name && !status?.peers.some(old => old.id === p.id));
			setActive(added?.id);
			setIssued(added && next.token ? { id: added.id, token: next.token } : undefined);
		}
		// A queued or imminent status read already includes the local sessions list.
		if (queued.current) void refresh("poll");
		else if (delayed.current === undefined && (interruptedRead || (command.op === "run" && command.direction !== "push"))) void refresh("sessions");
		return true;
	}
	function switchPeer(id: string) {
		if (peer?.id === id) return;
		setActive(id); setIssued(undefined); setError("");
		void refresh();
	}
	return <div className="min-w-0 space-y-3 break-words [overflow-wrap:anywhere]">
		<div className={row}>
			<button type="button" className={button} disabled={busy || loading} onClick={() => { setError(""); void refresh(); }}>Refresh</button>
			{(loading || busy) && <span role="status">{loading ? "Refreshing…" : saving === "run" ? "Sync running…" : saving === "connect" ? "Connecting…" : "Saving…"}</span>}
		</div>
		{(error || readError) && <p role="alert" className="text-error">{error || readError}</p>}
		{!chats && <p role="alert" className="text-error">Could not load sessions. Try refreshing.</p>}
		{status && <>
			<p className="text-muted-foreground">Tokens work until revoked, even when signed out. Only share them with a trusted connector.</p>
			{issued && issued.id === peer?.id ? <div className="space-y-2 rounded-md border border-border p-2">
				<p role="status">Copy the token for <bdi>{peer.name}</bdi> now. It won’t be shown again.</p>
				<input className={`${input} font-mono`} aria-label="New sync token" readOnly autoComplete="off" spellCheck={false} value={issued.token} onFocus={e => e.currentTarget.select()} />
				<button type="button" className={button} onClick={() => setIssued(undefined)}>Dismiss token</button>
			</div> : <Pairing canHost={status.canHost} busy={busy} send={send} />}
			{peer && <>
				<div role="group" aria-label="Links" className={`${row} border-t border-border pt-3`}>
					{status.peers.map(p => <button type="button" key={p.id} aria-pressed={p.id === peer.id} disabled={busy} onClick={() => switchPeer(p.id)}
						className={`${button} min-w-0 max-w-full aria-pressed:border-foreground aria-pressed:bg-muted`}><bdi>{p.name}</bdi></button>)}
				</div>
				<p className="text-muted-foreground">Offers send session titles. Acceptance allows future updates, including graph dependencies, saved tool results, copied text, paths and processed images, but not original files. Stopping leaves both copies.</p>
				<Link key={peer.id} peer={peer} chats={chats ?? []} busy={busy} send={send} />
			</>}
		</>}
	</div>;
}

export function SessionSync() {
	const [expanded, setExpanded] = useState(false);
	const id = useId();
	return <div data-testid="session-sync" className="mt-2 min-w-0 border-t border-border pt-2 text-xs">
		<button type="button" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(!expanded)}
			className="flex w-full items-center justify-between gap-3 rounded-sm px-1 py-1.5 text-left font-prose text-(length:--lh-prose-size) hover:bg-accent/50">
			Session sync<span aria-hidden className={`mr-1 size-2 border-b border-r ${expanded ? "rotate-45" : "-rotate-45"}`} />
		</button>
		<div id={id} hidden={!expanded} className="pt-2">{expanded && <SyncPanel />}</div>
	</div>;
}
