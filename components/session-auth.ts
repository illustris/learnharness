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

/** Reauthentication is always in a separate tab. The original document owns
 * its drafts; the new one receives neither the lesson URL nor its contents. */
export async function checkWorkspace(fetchImpl: typeof fetch, expected: string, signal: AbortSignal) {
	try {
		const response = await fetchImpl("/api/auth/session", { cache: "no-store", signal });
		if (response.status === 401) return "signed-out";
		if (!response.ok) return "unavailable";
		const body = await response.json();
		return body.workspace === expected ? "confirmed" : "different";
	} catch { return "unavailable"; }
}
