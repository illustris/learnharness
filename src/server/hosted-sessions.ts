import { createHash, randomBytes } from "node:crypto";
import process from "node:process";
import type { HostedConfig } from "./hosted-config.ts";
import { discover, OidcUnavailableError, readCookie, verifySessionToken, type SessionClaims } from "./oidc.ts";
import { hostedConfig } from "./hosted-config.ts";
import { requireCurrentUser } from "../core/user-context.ts";

// One Node process per installation. Next can load Proxy and route handlers
// in different module contexts, so keep the registry on the Node process.
interface Login {
	idToken: string;
	claims: SessionClaims;
	refreshToken: string;
	nonce: string;
	deadline: number;
	pending?: Promise<SessionClaims | undefined>;
}
const runtime = process as typeof process & { __lhHostedSessions?: Map<string, Login>; __lhHostedSweep?: NodeJS.Timeout };
const logins = runtime.__lhHostedSessions ??= new Map<string, Login>();
const prefix = "lh1_";
const maxIdle = 24 * 60 * 60 * 1000;
const maxSessions = 10_000;

export function currentWorkspaceBinding() {
	const config = hostedConfig();
	return config ? workspaceBinding(config, requireCurrentUser().sub) : undefined;
}

export function workspaceBinding(config: HostedConfig, sub: string) {
	// A non-authorizing precondition for writes from an already open tab.
	return createHash("sha256").update(JSON.stringify([config.issuer, config.clientId, sub])).digest("base64url");
}

function sessionKey(config: HostedConfig, handle: string) {
	return JSON.stringify([config.issuer, config.clientId, handle]);
}

function refreshDeadline(tokens: Record<string, unknown>, claims: SessionClaims) {
	const lifetime = tokens.refresh_expires_in;
	const idle = typeof lifetime === "number" && lifetime > 0 ? Math.min(maxIdle, lifetime * 1000) : maxIdle;
	return Math.max(claims.exp * 1000, Date.now() + idle);
}

function expireSessions() {
	const now = Date.now();
	for (const [key, login] of logins) if (login.deadline <= now) logins.delete(key);
}

export function startHostedSession(config: HostedConfig, tokens: Record<string, unknown>, claims: SessionClaims, idToken: string, nonce: string) {
	if (typeof tokens.refresh_token !== "string" || !tokens.refresh_token) return;
	expireSessions();
	if (logins.size >= maxSessions) throw new OidcUnavailableError("Session capacity exhausted", undefined);
	const handle = prefix + randomBytes(32).toString("base64url");
	logins.set(sessionKey(config, handle), {
		idToken, claims, nonce, refreshToken: tokens.refresh_token, deadline: refreshDeadline(tokens, claims),
	});
	if (!runtime.__lhHostedSweep) {
		runtime.__lhHostedSweep = setInterval(() => {
			expireSessions();
			if (!logins.size) {
				clearInterval(runtime.__lhHostedSweep);
				delete runtime.__lhHostedSweep;
			}
		}, 60_000);
		runtime.__lhHostedSweep.unref();
	}
	return handle;
}

export function endHostedSession(config: HostedConfig, handle: string | undefined) {
	if (!handle?.startsWith(prefix)) return handle;
	const key = sessionKey(config, handle);
	const login = logins.get(key);
	logins.delete(key);
	return login?.idToken;
}

async function renew(config: HostedConfig, key: string, login: Login): Promise<SessionClaims | undefined> {
	const invalidate = () => { logins.delete(key); return undefined; };
	try {
		const discovery = await discover(config);
		const body = new URLSearchParams({ grant_type: "refresh_token", client_id: config.clientId, refresh_token: login.refreshToken });
		if (config.clientSecret) body.set("client_secret", config.clientSecret);
		const response = await fetch(discovery.token_endpoint, {
			method: "POST", body, signal: AbortSignal.timeout(10_000), cache: "no-store", redirect: "error",
			headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
		});
		const tokens = await response.json() as Record<string, unknown>;
		if (!response.ok) {
			if (response.status === 400 && tokens.error === "invalid_grant") return invalidate();
			throw new Error("Renewal unavailable");
		}
		// Keycloak can rotate the grant even if JWKS is temporarily down.
		if (typeof tokens.refresh_token === "string" && tokens.refresh_token) login.refreshToken = tokens.refresh_token;
		if (typeof tokens.id_token !== "string") return invalidate();
		const claims = await verifySessionToken(config, tokens.id_token, Promise.resolve(discovery), { nonce: login.nonce, renewal: true });
		if (!claims || claims.sub !== login.claims.sub || claims.exp * 1000 <= Date.now()) return invalidate();
		if (logins.get(key) !== login) return; // logout won during the exchange
		login.idToken = tokens.id_token;
		login.claims = claims;
		login.deadline = refreshDeadline(tokens, claims);
		return claims;
	} catch {
		// Never log provider bodies, token parameters or client secrets. Preserve
		// the grant on transient failures so the next request can recover.
		throw new OidcUnavailableError("Sign-in renewal unavailable", undefined);
	}
}

async function hostedSessionClaims(config: HostedConfig, handle: string) {
	// Providers that issue no refresh grant use the original ID-token cookie.
	if (!handle.startsWith(prefix)) return verifySessionToken(config, handle);
	const key = sessionKey(config, handle);
	const login = logins.get(key);
	if (!login) return;
	if (login.deadline <= Date.now()) { logins.delete(key); return; }
	if (login.claims.exp * 1000 > Date.now()) return login.claims;
	// Renew before routing the original request. No body cloning or replay,
	// even if the first request after expiry is an answer or streamed upload.
	return login.pending ??= renew(config, key, login).finally(() => { delete login.pending; });
}

type SessionVerifier = (token: string) => Promise<SessionClaims | undefined>;
let verifier: SessionVerifier | undefined;
export function setSessionVerifierForTests(replacement: SessionVerifier | undefined): void {
	verifier = replacement;
}

/** Shared by Proxy and the streamed document handler. A workspace hint can
 * refuse a stale tab's request but never authorizes a request by itself. */
export async function sessionClaims(request: Request, config: HostedConfig): Promise<SessionClaims | undefined> {
	const token = readCookie(request, config.cookieName);
	if (!token) return;
	const claims = await (verifier ? verifier(token) : hostedSessionClaims(config, token));
	let expected = request.headers.get("x-lh-workspace");
	if (expected === null && request.method === "GET") {
		const url = new URL(request.url);
		if (url.pathname === "/api/events") expected = url.searchParams.get("workspace");
	}
	if (claims && expected !== null && expected !== workspaceBinding(config, claims.sub)) return;
	return claims;
}
