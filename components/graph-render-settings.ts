"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { DEFAULT_RENDER_SETTINGS, sanitizeRenderSettings, type GraphRenderSettings } from "@/src/core";
import { useServerResync } from "./server-events";

type Edit = (current: GraphRenderSettings) => GraphRenderSettings;
const endpoint = "/api/graph/render-settings";

/** The whole render record is replaced by PUT. Only edits made *after* an
 * invalidation may be rebased onto its GET; never save the old snapshot. */
export function useGraphRenderSettings() {
	const [settings, setSettings] = useState(DEFAULT_RENDER_SETTINGS);
	const current = useRef(settings);
	const userTouched = useRef(false);
	const request = useRef<AbortController | null>(null);
	const pending = useRef<Edit[] | null>([]);
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

	const cancel = useCallback(() => {
		clearTimeout(timer.current);
		request.current?.abort();
	}, []);
	const schedule = useCallback((signal: AbortSignal) => {
		clearTimeout(timer.current);
		timer.current = setTimeout(() => {
			if (signal.aborted) return;
			void fetch(endpoint, {
				method: "PUT", signal, headers: { "content-type": "application/json" },
				body: JSON.stringify(current.current),
			}).catch(err => { if (!signal.aborted) console.error("[graph] settings save failed:", err); });
		}, 400);
	}, []);
	const load = useCallback(async () => {
		cancel();
		userTouched.current = false;
		const controller = new AbortController();
		request.current = controller;
		const { signal } = controller;
		const edits: Edit[] = [];
		pending.current = edits;
		try {
			const response = await fetch(endpoint, { cache: "no-store", signal });
			if (!response.ok) throw new Error(String(response.status));
			const raw: unknown = await response.json();
			if (signal.aborted) return;
			current.current = edits.reduce((value, edit) => edit(value), sanitizeRenderSettings(raw));
			pending.current = null;
			setSettings(current.current);
			if (edits.length) schedule(signal);
		} catch {
			// Keep local controls usable, but never write an unverified base.
			controller.abort();
		}
	}, [cancel, schedule]);
	useEffect(() => { void load(); return cancel; }, [load, cancel]);
	useServerResync(() => { void load(); });

	const changeSettings = (edit: Edit) => {
		userTouched.current = true;
		current.current = edit(current.current);
		setSettings(current.current);
		const signal = request.current?.signal;
		if (!signal || signal.aborted) return;
		if (pending.current) pending.current.push(edit);
		else schedule(signal);
	};
	return { settings, changeSettings, userTouched };
}
