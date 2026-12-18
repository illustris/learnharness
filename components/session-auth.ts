// A provider's own 401 is not a reason to interrupt the learner's session.
export const SIGN_IN_REQUIRED = "Your sign-in expired. Sign in again to check what was saved before you submit.";

export function signedOutBody(status: number, text: string): boolean {
	if (status !== 401) return false;
	try { return JSON.parse(text)?.error === "Not signed in"; }
	catch { return false; }
}

export async function sessionFailure(response: Response) {
	const text = await response.text();
	return signedOutBody(response.status, text) ? SIGN_IN_REQUIRED : text;
}

/** Only same-origin application APIs receive the tab's workspace precondition.
 * Leave request bodies and abort signals with fetch, including streamed uploads. */
export function workspaceRequest(input: RequestInfo | URL, init: RequestInit | undefined, origin: string, workspace: string) {
	const url = new URL(input instanceof Request ? input.url : input, origin);
	if (url.origin !== origin || !url.pathname.startsWith("/api/")) return init;
	const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
	headers.set("x-lh-workspace", workspace);
	return { ...init, headers };
}

/** Verify the original account before unlocking any in-memory work. */
export async function checkWorkspace(fetchImpl: typeof fetch, expected: string, signal: AbortSignal) {
	try {
		const response = await fetchImpl("/api/auth/session", { cache: "no-store", signal });
		if (response.status === 401 && signedOutBody(401, await response.text())) return "signed-out";
		if (!response.ok) return "unavailable";
		const body = await response.json();
		if (typeof body?.workspace !== "string") return "unavailable";
		return body.workspace === expected ? "confirmed" : "different";
	} catch { return "unavailable"; }
}

/** Only real foreground interactions extend the activity window. Browser
 * suspension can delay timers arbitrarily, so compare wall time on every tick. */
export function watchSessionActivity(target: Window, check: () => Promise<void>) {
	const doc = target.document;
	const visible = () => doc.visibilityState === "visible" && doc.hasFocus();
	let lastInput = visible() ? Date.now() : -Infinity;
	let lastCheck = -Infinity;
	let pending = false;
	const probe = () => {
		if (pending || !visible() || Date.now() - lastCheck < 1_000) return;
		lastCheck = Date.now();
		pending = true;
		void check().finally(() => { pending = false; });
	};
	const resume = () => {
		if (!visible()) return;
		lastInput = Date.now();
		probe();
	};
	const input = (event: Event) => {
		if (!event.isTrusted || !visible()) return;
		if (Date.now() - lastInput >= 5 * 60_000) probe();
		lastInput = Date.now();
	};
	const inputs = ["pointerdown", "keydown", "input", "wheel", "touchmove"];
	for (const name of inputs) target.addEventListener(name, input, { capture: true, passive: true });
	doc.addEventListener("visibilitychange", resume);
	target.addEventListener("focus", resume);
	target.addEventListener("pageshow", resume);
	target.addEventListener("online", resume);
	const timer = target.setInterval(() => {
		if (Date.now() - lastInput < 5 * 60_000) probe();
	}, 60_000);
	return () => {
		target.clearInterval(timer);
		for (const name of inputs) target.removeEventListener(name, input, true);
		doc.removeEventListener("visibilitychange", resume);
		target.removeEventListener("focus", resume);
		target.removeEventListener("pageshow", resume);
		target.removeEventListener("online", resume);
	};
}
