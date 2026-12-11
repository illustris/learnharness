"use client";

/**
 * THE USER CHIP (hosted multi-user wave): who the browser is signed in as,
 * and the way out. Rendered in the sidebar's bottom-pinned row next to the
 * Settings entry. Renders NOTHING outside hosted mode — GET /api/auth/session
 * answers 401 there (no session cookie, no proxy), which this component
 * treats as "no chip": desktop and plain dev look exactly as before.
 *
 * Plain anchor to /api/auth/logout (a full navigation, not fetch): signing
 * out must drop the page's in-memory state with the cookie.
 */

import { useEffect, useState } from "react";
import { LogOutIcon } from "lucide-react";

interface SessionUser {
	sub: string;
	email?: string;
	name?: string;
}

/** The label: the person's name, else their email, else the raw id. */
export function userLabel(user: SessionUser): string {
	return user.name?.trim() || user.email?.trim() || user.sub;
}

export function UserChip() {
	const [user, setUser] = useState<SessionUser | null>(null);
	useEffect(() => {
		let cancelled = false;
		// The existing raw-fetch idiom (see the sidebar's chats refresh): no
		// shared helper exists, and this must not throw on the plain 401.
		void (async () => {
			try {
				const res = await fetch("/api/auth/session", { cache: "no-store" });
				if (!res.ok) return;
				const body = (await res.json()) as { user?: SessionUser };
				if (!cancelled && body.user?.sub) setUser(body.user);
			} catch {
				/* offline, or a server restart in dev — no chip until it is back */
			}
		})();
		return () => {
			cancelled = true;
		};
	}, []);
	if (!user) return null;
	const label = userLabel(user);
	return (
		<div className="flex items-center gap-1.5 px-3 pb-1.5 pt-1 text-xs text-muted-foreground" data-testid="user-chip">
			<span
				className="min-w-0 flex-1 truncate text-left normal-case tracking-normal"
				title={user.email && label !== user.email ? user.email : undefined}
				data-testid="user-chip-name"
			>
				{label}
			</span>
			<a
				href="/api/auth/logout"
				data-testid="sign-out"
				title="Sign out"
				className="flex items-center gap-1 rounded-md px-2 py-1 uppercase tracking-wider transition-colors hover:bg-accent hover:text-foreground"
			>
				<LogOutIcon className="size-3" />
				<span className="sr-only">Sign out</span>
			</a>
		</div>
	);
}
