import { createHash, randomBytes } from "node:crypto";
import process from "node:process";
import { hostedConfig, type HostedConfig } from "./hosted-config.ts";
import { discover, OidcUnavailableError, readCookie, verifySessionToken, type SessionClaims } from "./oidc.ts";
import { requireCurrentUser } from "../core/user-context.ts";
import { loginRecord } from "../store/hosted-sessions.ts";

interface Login {
	idToken: string;
	claims: SessionClaims;
	refreshToken: string;
	nonce: string;
	absolute: number;
	idle: number;
	deadline: number;
	renewAfter: number;
}
const runtime = process as typeof process & { __lhRenewals?: Map<string, Promise<SessionClaims | undefined>> };
const renewals = runtime.__lhRenewals ??= new Map();
const handlePattern = /^lh1_[A-Za-z0-9_-]{43}$/;
const maxIdle = 7 * 86_400_000;
export const SESSION_MAX_SECONDS = 30 * 86_400;

export function currentWorkspaceBinding() {
	const config = hostedConfig();
	return config ? workspaceBinding(config, requireCurrentUser().sub) : undefined;
}

export function workspaceBinding(config: HostedConfig, sub: string) {
	return createHash("sha256").update(JSON.stringify([config.issuer, config.clientId, sub])).digest("base64url");
}

function recordFor(config: HostedConfig, handle: string) {
	return loginRecord(handle, config.issuer, config.clientId, config.stateKey ?? config.clientSecret);
}

type RecordStore = ReturnType<typeof recordFor>;

function lifetime(tokens: Record<string, unknown>, claims: SessionClaims, absolute: number, idle: number) {
	const now = Date.now();
	const remaining = tokens.refresh_expires_in;
	const provider = typeof remaining === "number" && remaining > 0 ? now + remaining * 1000 : Infinity;
	const exp = claims.exp * 1000;
	return {
		absolute, idle, deadline: Math.min(absolute, idle, Math.max(exp, provider)),
		renewAfter: exp - Math.min(75_000, (exp - now) / 4),
	};
}

export function startHostedSession(config: HostedConfig, tokens: Record<string, unknown>, claims: SessionClaims, idToken: string, nonce: string) {
	if (typeof tokens.refresh_token !== "string" || !tokens.refresh_token) return;
	const handle = "lh1_" + randomBytes(32).toString("base64url");
	const now = Date.now();
	const login: Login = {
		idToken, claims, nonce, refreshToken: tokens.refresh_token,
		...lifetime(tokens, claims, now + SESSION_MAX_SECONDS * 1000, now + maxIdle),
	};
	recordFor(config, handle).create(JSON.stringify(login), login.deadline);
	return handle;
}

export function endHostedSession(config: HostedConfig, handle: string | undefined) {
	if (!handle?.startsWith("lh1_")) return handle;
	if (!handlePattern.test(handle)) return;
	const record = recordFor(config, handle);
	const text = record.read();
	record.remove();
	return text ? (JSON.parse(text) as Login).idToken : undefined;
}

async function renew(config: HostedConfig, store: RecordStore, login: Login, active: boolean): Promise<SessionClaims | undefined> {
	const invalidate = () => { store.remove(); return undefined; };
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
	if (typeof tokens.id_token !== "string") return invalidate();
	// Keep a rotated grant across a JWKS outage or process restart. Never
	// publish identity from the response until verification succeeds.
	if (typeof tokens.refresh_token === "string" && tokens.refresh_token && tokens.refresh_token !== login.refreshToken) {
		login.refreshToken = tokens.refresh_token;
		if (!store.update(JSON.stringify(login), login.deadline)) return;
	}
	const claims = await verifySessionToken(config, tokens.id_token, Promise.resolve(discovery), { nonce: login.nonce, renewal: true });
	if (!claims || claims.sub !== login.claims.sub || claims.exp * 1000 <= Date.now()) return invalidate();
	const next: Login = {
		...login, idToken: tokens.id_token, claims,
		...lifetime(tokens, claims, login.absolute, active ? Date.now() + maxIdle : login.idle),
	};
	if (store.update(JSON.stringify(next), next.deadline)) return claims;
}

async function hostedSessionClaims(request: Request, config: HostedConfig, handle: string, expected: string | null) {
	if (!handle.startsWith("lh1_")) return verifySessionToken(config, handle);
	if (!handlePattern.test(handle)) return;
	const store = recordFor(config, handle);
	const text = store.read();
	if (!text) return;
	const login = JSON.parse(text) as Login;
	const now = Date.now();
	if (login.deadline <= now || (expected !== null && expected !== workspaceBinding(config, login.claims.sub))) return;
	const heartbeat = request.headers.get("x-lh-active") === "1" && new URL(request.url).pathname === "/api/auth/session";
	const active = heartbeat || request.method === "POST" || request.headers.get("sec-fetch-mode") === "navigate";
	if (login.claims.exp * 1000 > now && (!heartbeat || now < login.renewAfter)) return login.claims;
	// Never replay the original request, even when it is a streamed upload.
	const pending = renewals.get(store.id);
	if (pending) return pending;
	const task = renew(config, store, login, active).finally(() => renewals.delete(store.id));
	renewals.set(store.id, task);
	return task;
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
	let expected = request.headers.get("x-lh-workspace");
	if (expected === null && request.method === "GET") {
		const url = new URL(request.url);
		if (url.pathname === "/api/events") expected = url.searchParams.get("workspace");
	}
	try {
		const claims = await (verifier ? verifier(token) : hostedSessionClaims(request, config, token, expected));
		if (claims && expected !== null && expected !== workspaceBinding(config, claims.sub)) return;
		return claims;
	} catch {
		throw new OidcUnavailableError("Sign-in verification unavailable", undefined);
	}
}
