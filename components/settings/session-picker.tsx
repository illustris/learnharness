"use client";

import { useState } from "react";
import type { ChatListItem } from "@/src/core";

const button = "rounded-sm border border-border px-3 py-1.5 text-xs font-ui hover:bg-muted disabled:opacity-50 disabled:cursor-not-allowed";

export function SessionPicker({ chats, selected, choose, disabled, allowSelectAll, label }: {
	chats: Pick<ChatListItem, "id" | "title" | "kind">[];
	selected: Set<string>;
	choose: (ids: Set<string>) => void;
	disabled: boolean;
	allowSelectAll: boolean;
	label: string;
}) {
	const [query, setQuery] = useState("");
	const term = query.toLowerCase();
	const matches = term ? chats.filter(chat => chat.title.toLowerCase().includes(term)) : chats;
	function toggle(id: string) {
		const next = new Set(selected);
		if (!next.delete(id)) next.add(id);
		choose(next);
	}
	return <fieldset disabled={disabled} className="min-w-0 space-y-2 text-xs">
		<legend className="sr-only">{allowSelectAll ? "Sessions to export" : "Sessions to share"}</legend>
		<input type="search" placeholder={label} aria-label={label} disabled={disabled} value={query} onInput={e => setQuery(e.currentTarget.value)} className="w-full min-w-0 rounded-sm border border-border bg-background p-2 text-xs" />
		<div className="flex flex-wrap items-center gap-2">
			{allowSelectAll && <button type="button" className={button} onClick={() => choose(new Set(chats.map(chat => chat.id)))}>Select all</button>}
			<button type="button" className={button} disabled={!selected.size} onClick={() => choose(new Set())}>Clear selection</button>
			<span aria-live="polite">{selected.size} selected</span>
		</div>
		<div className="max-h-52 overflow-y-auto">
			{matches.map(chat => <label key={chat.id} className="flex items-center gap-2 py-1">
				<input type="checkbox" disabled={disabled} checked={selected.has(chat.id)} onChange={() => toggle(chat.id)} />
				<span className="min-w-0 flex-1 break-words">{chat.title}</span><span className="text-muted-foreground">{chat.kind ?? "teach"}</span>
			</label>)}
			{!matches.length && <p className="text-muted-foreground">{term ? "No matching sessions." : "No sessions available."}</p>}
		</div>
	</fieldset>;
}
