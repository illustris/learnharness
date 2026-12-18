"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { HostDialog } from "./host-dialog";
import { sessionExpiredLocation, useSessionRecovery } from "./server-events";

const messages = {
	"signed-out": "Sign in with the same account to continue.",
	different: "That's a different account. Sign in with the account you used for this lesson.",
	unavailable: "Couldn't check your sign-in. Check your connection and try again.",
	unsynced: "Couldn't confirm what was saved. Keep this tab open and try again in a moment.",
};
const login = sessionExpiredLocation("/api/auth/complete");

export function SessionRecoveryDialog() {
	const recover = useSessionRecovery();
	return recover ? <SignIn recover={recover} /> : null;
}

function SignIn({ recover }: { recover: NonNullable<ReturnType<typeof useSessionRecovery>> }) {
	const button = useRef<HTMLButtonElement>(null);
	const popup = useRef<Window | null>(null);
	const checking = useRef(false);
	const again = useRef(false);
	const [blocked, setBlocked] = useState(false);
	const [status, setStatus] = useState("");
	const check = useCallback(async () => {
		if (checking.current) { again.current = true; return; }
		checking.current = true;
		try {
			do {
				again.current = false;
				setStatus("Checking your sign-in and saved work...");
				const result = await recover();
				if (result === "confirmed") return;
				setStatus(messages[result]);
			} while (again.current);
		} catch { setStatus(messages.unsynced); }
		finally { checking.current = false; }
	}, [recover]);
	useEffect(() => {
		const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("lh:signin") : null;
		if (channel) channel.onmessage = event => { if (event.data === "complete") void check(); };
		const visible = () => { if (!document.hidden) void check(); };
		window.addEventListener("focus", check);
		document.addEventListener("visibilitychange", visible);
		return () => {
			channel?.close();
			window.removeEventListener("focus", check);
			document.removeEventListener("visibilitychange", visible);
		};
	}, [check]);

	function signIn() {
		if (popup.current && !popup.current.closed) { popup.current.focus(); return; }
		// Opening blank lets us distinguish a blocked popup from noopener's
		// null return. Disconnect the opener before navigating to the IdP.
		const child = window.open("about:blank", "_blank", "popup,width=500,height=680");
		if (!child) { setBlocked(true); setStatus(""); return; }
		child.opener = null;
		child.location.replace(login);
		popup.current = child;
		setBlocked(false);
		setStatus("Waiting for sign-in...");
	}

	return <HostDialog open onClose={() => "blocked"} aria-labelledby="session-recovery-title" initialFocusRef={button}
		backdropProps={{ className: "fixed inset-0 flex items-center justify-center bg-background/80 p-4" }}
		frame={<div className="w-full max-w-md rounded-md border bg-card p-5 shadow-xl" onKeyDown={event => {
			if (event.key !== "Tab") return;
			event.preventDefault(); event.stopPropagation();
			const actions = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("a,button"));
			const index = actions.indexOf(document.activeElement as HTMLElement);
			actions[(index + (event.shiftKey ? -1 : 1) + actions.length) % actions.length]?.focus();
		}} />}>
		<h2 id="session-recovery-title" className="font-title text-2xl">Sign in to continue</h2>
		<p className="mt-2 text-sm leading-relaxed">Your work stays in this tab. Sign in with the same account to pick up where you left off. Nothing will be submitted automatically.</p>
		{blocked && <p className="mt-3 text-sm" role="alert">Popup blocked. <a className="underline" href={login} target="_blank" rel="noopener noreferrer">Open a sign-in tab</a> instead.</p>}
		<p role="status" className="mt-2 text-sm text-muted-foreground">{status}</p>
		<div className="mt-5 flex flex-wrap gap-2">
			<button ref={button} type="button" onClick={signIn} className="rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground">Sign in</button>
			{status && status !== "Waiting for sign-in..." && <button type="button" onClick={check} className="rounded-md border px-3 py-2 text-sm hover:bg-accent">Check again</button>}
		</div>
	</HostDialog>;
}
