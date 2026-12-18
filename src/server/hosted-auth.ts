/**
 * HOSTED AUTH ROUTES (hosted multi-user wave): the Authorization Code +
 * PKCE flow against the operator's OIDC provider, driven by three routes
 * (app/api/auth/*). All of this is public — the proxy lets exactly these
 * paths through without a session.
 *
 *   GET /api/auth/login?returnTo=<path>
 *     302 → the provider's authorization endpoint. state, the PKCE
 *     verifier, the nonce and returnTo ride in ONE encrypted+signed
 *     short-lived cookie (lh_oidc_tx) — the server holds nothing.
 *
 *   GET /api/auth/callback?code&state
 *     verifies state (constant-time), exchanges the code, verifies the
 *     id_token (issuer, audience, nonce, authorized party), mints the
 *     session and 303s to returnTo. Refresh grants stay on the server.
 *
 *   GET /api/auth/logout
 *     clears both cookies; when the provider advertises an end-session
 *     endpoint, 303s there with the post-logout redirect and the id_token
 *     hint, so the provider's own session ends too.
 *
 * redirect_uri is built from the request's ADDRESSED origin
 * (subscriptionRequestOrigin) — never a forwarded header. Behind a proxy
 * the operator lists the public name in LH_ALLOWED_HOSTS.
 */

import { endHostedSession, SESSION_MAX_SECONDS, startHostedSession } from "./hosted-sessions.ts";
import type { HostedConfig } from "./hosted-config.ts";
import { hostedConfig } from "./hosted-config.ts";
import { subscriptionRequestOrigin } from "./desktop-access.ts";
import {
	LOGIN_COOKIE_OPTIONS,
	TRANSACTION_COOKIE,
	discover,
	equalStates,
	newState,
	openTransaction,
	pkceChallenge,
	readCookie,
	safeReturnTo,
	sealTransaction,
	verifySessionToken,
} from "./oidc.ts";

const NO_STORE = { "Cache-Control": "no-store" };

/** A redirect. A list of cookies MUST become SEPARATE Set-Cookie header lines:
 *  joined with ", " they are not a separator (RFC 6265 — a comma is legal
 *  inside a cookie's own Expires value), and on this runtime even an array
 *  passed to the Response constructor is collapsed into one header (verified:
 *  getSetCookie().length === 1). Headers.append is the one form that yields
 *  one header per cookie. */
function redirect(location: string, status: 302 | 303, headers: Record<string, string | string[]> = {}): Response {
	const outgoing = new Headers(NO_STORE);
	outgoing.set("Location", location);
	for (const [name, value] of Object.entries(headers)) {
		for (const item of Array.isArray(value) ? value : [value]) outgoing.append(name, item);
	}
	return new Response(null, { status, headers: outgoing });
}

function cleared(name: string, secure: boolean): string {
	return `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

function providerError(message: string): Response {
	// Never echo provider responses: they can carry tokens or personal data.
	console.error(`[auth] ${message}`);
	return new Response("Sign-in failed. Start again from the application.", { status: 502, headers: { ...NO_STORE, "Content-Type": "text/plain; charset=utf-8" } });
}

/** GET /api/auth/login */
export async function hostedAuthLogin(request: Request): Promise<Response> {
	const config = hostedConfig();
	if (!config) return new Response("Hosted mode is not enabled.", { status: 404 });
	const url = new URL(request.url);
	const origin = subscriptionRequestOrigin(request);
	if (!origin) return providerError("login request has no usable origin");
	const state = newState();
	const verifier = newState();
	const nonce = newState();
	const transaction = await sealTransaction(config, { state, verifier, nonce, returnTo: safeReturnTo(url.searchParams.get("returnTo")) });
	let authorization: string;
	try {
		const d = await discover(config);
		authorization = d.authorization_endpoint;
	} catch (error) {
		console.error("[auth] discovery failed during login:", error);
		return new Response("The identity provider could not be reached. Try again shortly.", { status: 503, headers: { ...NO_STORE, "Content-Type": "text/plain; charset=utf-8" } });
	}
	const target = new URL(authorization);
	target.searchParams.set("client_id", config.clientId);
	target.searchParams.set("redirect_uri", `${origin}${config.redirectPath}`);
	target.searchParams.set("response_type", "code");
	target.searchParams.set("scope", "openid profile email");
	target.searchParams.set("state", state);
	target.searchParams.set("nonce", nonce);
	target.searchParams.set("code_challenge", pkceChallenge(verifier));
	target.searchParams.set("code_challenge_method", "S256");
	return redirect(target.href, 302, {
		"Set-Cookie": `${TRANSACTION_COOKIE}=${transaction}; Path=/; ${cookieAttributes(config.cookieSecure, LOGIN_COOKIE_OPTIONS(config.cookieSecure).maxAge)}`,
	});
}

function cookieAttributes(secure: boolean, maxAge: number): string {
	return `Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

/** GET /api/auth/callback */
export async function hostedAuthCallback(request: Request): Promise<Response> {
	const config = hostedConfig();
	if (!config) return new Response("Hosted mode is not enabled.", { status: 404 });
	const url = new URL(request.url);
	const origin = subscriptionRequestOrigin(request);
	// The transaction cookie is cleared on EVERY exit path: a code and a
	// verifier are single-use, and a replayed callback must start over.
	const clear = { "Set-Cookie": cleared(TRANSACTION_COOKIE, config.cookieSecure) };
	const transaction = await openTransaction(config, readCookie(request, TRANSACTION_COOKIE));
	const code = url.searchParams.get("code");
	const state = url.searchParams.get("state");
	if (!transaction || !origin || !code || !state || !equalStates(state, transaction.state)) {
		return redirect("/api/auth/login", 303, clear);
	}
	const returnTo = safeReturnTo(transaction.returnTo);
	if (url.searchParams.get("error")) return redirect(returnTo, 303, clear);

	let tokens: unknown;
	try {
		const d = await discover(config);
		const body = new URLSearchParams({
			grant_type: "authorization_code",
			code,
			redirect_uri: `${origin}${config.redirectPath}`,
			client_id: config.clientId,
			code_verifier: transaction.verifier,
		});
		if (config.clientSecret) body.set("client_secret", config.clientSecret);
		const response = await fetch(d.token_endpoint, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
			body,
			signal: AbortSignal.timeout(10_000),
			cache: "no-store", redirect: "error",
		});
		if (!response.ok) throw new Error(`token endpoint answered ${response.status}`);
		tokens = await response.json();
	} catch (error) {
		return providerError(`token exchange failed: ${error instanceof Error ? error.message : "unknown error"}`);
	}
	const idToken = tokens !== null && typeof tokens === "object" && "id_token" in tokens && typeof tokens.id_token === "string"
		? tokens.id_token
		: undefined;
	if (!idToken) return providerError("token response carried no id_token");

	// The nonce binds this id_token to THIS login; the JWKS signature, iss,
	// aud and exp are verified with it. A verified token whose nonce differs
	// is a replay or injection and must not mint a session.
	let claims;
	try {
		claims = await verifySessionToken(config, idToken, discover(config), { nonce: transaction.nonce });
	} catch (error) {
		console.error("[auth] id_token verification failed:", error);
		return providerError("the issued id_token could not be verified");
	}
	if (!claims) return providerError("the issued id_token was rejected");

	// Never renew the browser cookie on a background request. Its hard
	// expiry matches the server cap; provider and idle limits can end it earlier.
	const maxAgeSeconds = Math.max(0, Math.floor(claims.exp - Date.now() / 1000));
	if (maxAgeSeconds === 0) return providerError("the issued id_token is already expired");
	let handle: string | undefined;
	try {
		handle = startHostedSession(config, tokens as Record<string, unknown>, claims, idToken, transaction.nonce);
		endHostedSession(config, readCookie(request, config.cookieName));
	} catch { return new Response("Sign-in is temporarily unavailable. Try again shortly.", { status: 503, headers: NO_STORE }); }
	const session = `${config.cookieName}=${handle ?? idToken}; Path=/; ${cookieAttributes(config.cookieSecure, handle ? SESSION_MAX_SECONDS : maxAgeSeconds)}`;
	return redirect(returnTo, 303, { "Set-Cookie": [session, cleared(TRANSACTION_COOKIE, config.cookieSecure)] });
}


/** GET /api/auth/logout */
export async function hostedAuthLogout(request: Request): Promise<Response> {
	const config = hostedConfig();
	if (!config) return new Response("Hosted mode is not enabled.", { status: 404 });
	const origin = subscriptionRequestOrigin(request);
	let idToken: string | undefined;
	try { idToken = endHostedSession(config, readCookie(request, config.cookieName)); }
	catch { return new Response("Could not finish signing out. Please retry.", { status: 503, headers: NO_STORE }); }
	const cookies = [cleared(config.cookieName, config.cookieSecure), cleared(TRANSACTION_COOKIE, config.cookieSecure)];
	let endSession: string | undefined;
	if (origin) {
		try {
			const d = await discover(config);
			if (d.end_session_endpoint) endSession = d.end_session_endpoint;
		} catch {
			/* the provider is unreachable — still clear the local session */
		}
	}
	if (endSession && origin) {
		const target = new URL(endSession);
		target.searchParams.set("post_logout_redirect_uri", `${origin}/`);
		if (idToken) target.searchParams.set("id_token_hint", idToken);
		return redirect(target.href, 303, { "Set-Cookie": cookies });
	}
	return redirect("/", 303, { "Set-Cookie": cookies });
}
