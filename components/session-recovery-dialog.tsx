"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { HostDialog } from "./host-dialog";
import { sessionExpiredLocation, useSessionRecovery } from "./server-events";

const messages = {
	"signed-out": "Sign-in hasn't finished. Return here after signing in.",
	different: "That's a different account. Sign in with the account you used in this tab.",
	unavailable: "Couldn't check your sign-in. Check your connection and try again.",
	unsynced: "Couldn't confirm what was saved. Keep this tab open and check again in a moment.",
};

export function SessionRecoveryDialog() {
	const recover = useSessionRecovery();
	return recover ? <SignIn recover={recover} /> : null;
}

function SignIn({ recover }: { recover: NonNullable<ReturnType<typeof useSessionRecovery>> }) {
	const link = useRef<HTMLAnchorElement>(null);
	const retry = useRef<HTMLButtonElement>(null);
	const checking = useRef(false);
	const [status, setStatus] = useState("");
	const check = useCallback(async () => {
		if (checking.current) return;
		checking.current = true;
		setStatus("Checking your sign-in and saved work...");
		try {
			const result = await recover();
			if (result !== "confirmed") setStatus(messages[result]);
		} catch { setStatus(messages.unsynced); }
		finally { checking.current = false; }
	}, [recover]);
	useEffect(() => {
		window.addEventListener("focus", check);
		return () => window.removeEventListener("focus", check);
	}, [check]);

	return <HostDialog open onClose={() => "blocked"} aria-labelledby="session-recovery-title" initialFocusRef={link}
		backdropProps={{ className: "fixed inset-0 flex items-center justify-center bg-background/80 p-4" }}
		frame={<div className="w-full max-w-md rounded-md border bg-card p-5 shadow-xl" onKeyDown={event => {
			if (event.key !== "Tab") return;
			event.preventDefault(); event.stopPropagation();
			(document.activeElement === link.current ? retry : link).current?.focus();
		}} />}>
		<h2 id="session-recovery-title" className="font-title text-2xl">Sign in again</h2>
		<p className="mt-2 text-sm leading-relaxed">Keep this tab open to preserve your draft. Sign in with the same account in a new tab, then return here. We'll check what was saved without resubmitting anything.</p>
		<p role="status" className="mt-2 text-sm text-muted-foreground">{status}</p>
		<div className="mt-5 flex flex-wrap gap-2">
			<a ref={link} href={sessionExpiredLocation("/api/auth/complete")} target="_blank" rel="noopener noreferrer" className="rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground">Sign in (new tab)</a>
			<button ref={retry} type="button" onClick={check} className="rounded-md border px-3 py-2 text-sm hover:bg-accent">Check again</button>
		</div>
	</HostDialog>;
}
