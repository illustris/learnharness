import { NextResponse, type NextRequest } from "next/server";
import { apiRequestRefusal } from "./src/server/desktop-access.ts";
import { hostedConfig } from "./src/server/hosted-config.ts";
import { NOT_SIGNED_IN, USER_HEADERS } from "./src/server/request-user.ts";
import type { HostedConfig } from "./src/server/hosted-config.ts";
import { OidcUnavailableError } from "./src/server/oidc.ts";
import { sessionClaims } from "./src/server/hosted-sessions.ts";

/** THE REQUEST GATE. Two modes, decided per request:
 *
 *  HOSTED (LH_OIDC_ISSUER set) — every page and every /api route requires
 *  a verified session, except the three auth routes and the token-only
 *  session-sync POST. The signed-in user is
 *  handed to the handlers in x-lh-user* headers, which are STRIPPED from
 *  the incoming request first: only this gate can ever set them, so a
 *  handler may trust them. Identity replaces the Host allowlist (that was
 *  DNS-rebinding defense for an auth-less local server); the same-origin
 *  check on writes STAYS, because the session cookie is ambient and a
 *  cross-site page could otherwise ride it.
 *
 *  DESKTOP / DEV — today's behavior, unchanged: the browser-only checks
 *  (or the desktop secret) alone decide.
 *
 * The one streamed document route is excluded from the matcher (Next
 * silently truncates a cloned Proxy body) and enforces the identical
 * policy inside its handler through the same apiRequestRefusal. */

/** The only paths served without a session. Exactly the three auth
 *  routes — /api/auth/session is deliberately NOT here: it is the
 *  client's "am I still signed in" probe and must reach the gate's 401. */
const PUBLIC_PATHS: Record<string, true> = {
	"/api/auth/login": true,
	"/api/auth/callback": true,
	"/api/auth/logout": true,
};

const noStore = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

function unauthorized(request: NextRequest, path: string): NextResponse {
	if (path === "/api" || path.startsWith("/api/")) {
		return NextResponse.json({ error: NOT_SIGNED_IN }, { status: 401, headers: noStore });
	}
	const method = request.method.toUpperCase();
	const status = method === "GET" || method === "HEAD" ? 307 : 303;
	const returnTo = `${path}${request.nextUrl.search}`;
	const login = new URL("/api/auth/login", request.nextUrl.origin);
	login.searchParams.set("returnTo", returnTo);
	return NextResponse.redirect(login, { status, headers: noStore });
}

/** The hosted half, asynchronous because session verification is. */
async function hostedGate(request: NextRequest, config: HostedConfig): Promise<NextResponse> {
	const path = request.nextUrl.pathname;
	if (path in PUBLIC_PATHS) return NextResponse.next();
	const refusal = apiRequestRefusal(request);
	const sync = path === "/api/session-sync" && request.method === "POST";
	if (refusal) return NextResponse.json(sync ? { code: "forbidden", error: "This action is not allowed." } : { error: refusal }, { status: 403, headers: noStore });
	if (sync) {
		// Routing only. Grants live in the app process, not the proxy runtime.
		const headers = new Headers(request.headers);
		if (!/^Bearer lhs1_[A-Za-z0-9_-]{43}$/.test(headers.get("authorization") ?? "")) {
			return NextResponse.json({ code: "unauthorized", error: "Invalid or revoked grant." }, { status: 401, headers: noStore });
		}
		for (const name of [...USER_HEADERS, "cookie", "x-lh-workspace"]) headers.delete(name);
		return NextResponse.next({ request: { headers } });
	}
	let claims;
	try {
		claims = await sessionClaims(request, config);
	} catch (error) {
		if (error instanceof OidcUnavailableError) {
			console.error("[auth] identity provider unavailable");
			return new NextResponse("Sign-in is temporarily unavailable. Try again shortly.", { status: 503, headers: { ...noStore, "Content-Type": "text/plain; charset=utf-8" } });
		}
		throw error;
	}
	if (!claims) return unauthorized(request, path);

	// Overwrite, never append: whatever the client sent under these names is
	// gone before the handler sees the request.
	const headers = new Headers(request.headers);
	for (const name of USER_HEADERS) headers.delete(name);
	headers.set("x-lh-user", claims.sub);
	if (claims.email) headers.set("x-lh-user-email", claims.email);
	if (claims.name) headers.set("x-lh-user-name", claims.name);
	return NextResponse.next({ request: { headers } });
}

/** Synchronous on the desktop / dev path (today's contract — the existing
 *  tests read `.status` straight off the return value); a Promise only in
 *  hosted mode, where verifying the session is asynchronous. */
export function proxy(request: NextRequest): NextResponse | Promise<NextResponse> {
	const config = hostedConfig();
	if (!config) {
		const refusal = apiRequestRefusal(request);
		if (refusal) {
			return NextResponse.json({ error: refusal }, { status: 403, headers: noStore });
		}
		return NextResponse.next();
	}
	return hostedGate(request, config);
}

export const config = {
	// Must remain static literals. Three concerns, three patterns: all of
	// /api (the streamed document route alone is exempt — see
	// createPluginDocumentRoute), and every page outside /api and Next's
	// own static assets. The page pattern deliberately uses a bare `api`
	// prefix (not `api(/|$)`): a capture group nested inside a lookahead
	// compiles into Next's matcher in a way that routes the match through
	// the work AsyncLocalStorage, which is unavailable under the plain test
	// runner — and the app has no `api`-prefixed page, so the wider
	// exclusion costs nothing (/apix and /api-other stay out, as before).
	matcher: [
		"/api",
		"/api/((?!plugins/[^/]+/documents/markdown/?$).*)",
		"/((?!api|_next/static|_next/image|favicon.ico).*)",
	],
};
