/**
 * OIDC, without an SDK (hosted multi-user wave): discovery against the
 * operator's issuer, signature verification of the session token against
 * the issuer's JWKS, and the encrypted login-transaction cookie. jose
 * (already a dependency) does the cryptography.
 *
 * ERROR LAW — two very different failures, never confused:
 *   • an INVALID OR EXPIRED token  → undefined (the user is signed out);
 *   • an unreachable IdP / JWKS    → THROWS, so the gate answers 503 rather
 *     than telling every signed-in user they are signed out during an
 *     identity-provider outage.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { EncryptJWT, createRemoteJWKSet, errors, jwtDecrypt, jwtVerify, type JWTPayload, type RemoteJWKSet } from "jose";
import type { HostedConfig } from "./hosted-config.ts";

export interface OidcDiscovery {
	issuer: string;
	authorization_endpoint: string;
	token_endpoint: string;
	jwks_uri: string;
	end_session_endpoint?: string;
}

interface DiscoveryGlobal {
	__lhOidcDiscovery?: Map<string, Promise<OidcDiscovery>>;
	__lhOidcJwks?: Map<string, RemoteJWKSet>;
}
function global(): DiscoveryGlobal {
	return globalThis as typeof globalThis & DiscoveryGlobal;
}

/** GET <issuer>/.well-known/openid-configuration. The document is cached
 *  per issuer for the process (an IdP does not move its endpoints without
 *  rotating its signing keys too, and every request needs this answer).
 *  A document for another issuer is refused — never trust a metadata
 *  document's self-description over the configured one. */
export async function discover(config: HostedConfig, fetchImpl: typeof fetch = fetch): Promise<OidcDiscovery> {
	const cache = (global().__lhOidcDiscovery ??= new Map());
	let pending = cache.get(config.issuer);
	if (!pending) {
		pending = (async () => {
			const response = await fetchImpl(`${config.issuer}/.well-known/openid-configuration`, {
				headers: { accept: "application/json" },
				signal: AbortSignal.timeout(10_000),
				cache: "no-store",
			});
			if (!response.ok) throw new Error(`OIDC discovery at ${config.issuer} answered ${response.status}`);
			const body = (await response.json()) as Partial<OidcDiscovery>;
			if (body.issuer !== config.issuer) throw new Error(`OIDC discovery for ${config.issuer} reports issuer ${body.issuer}`);
			if (!body.authorization_endpoint || !body.token_endpoint || !body.jwks_uri) throw new Error(`OIDC discovery for ${config.issuer} is incomplete`);
			return body as OidcDiscovery;
		})();
		cache.set(config.issuer, pending);
		// A failed discovery must not poison the cache: the next request retries.
		void pending.catch(() => cache.delete(config.issuer));
	}
	return pending;
}


function jwks(discovery: OidcDiscovery): RemoteJWKSet {
	const cache = (global().__lhOidcJwks ??= new Map());
	let set = cache.get(discovery.jwks_uri);
	if (!set) {
		set = createRemoteJWKSet(new URL(discovery.jwks_uri), { timeoutDuration: 5000 });
		cache.set(discovery.jwks_uri, set);
	}
	return set;
}

export interface SessionClaims {
	sub: string;
	email?: string;
	name?: string;
	exp: number;
}

/** The identity provider could not be reached. Distinct from an invalid
 *  session: callers answer 503, never "signed out". */
export class OidcUnavailableError extends Error {
	constructor(message: string, readonly cause: unknown) {
		super(message);
		this.name = "OidcUnavailableError";
	}
}

/** Extra checks for a token that is being MINTED as a session (the
 *  callback): the nonce this login generated, binding the id_token to
 *  this login rather than any earlier one for the same client. */
export interface MintChecks {
	nonce: string;
}

/** The claims of a session token, or undefined when it is invalid, expired,
 *  or not for this client. Signature is checked against the issuer's JWKS;
 *  with `mint`, the nonce must match and a present `azp` must be this client.
 *  Throws OidcUnavailableError when the issuer cannot be reached. */
export async function verifySessionToken(config: HostedConfig, token: string, discovery: Promise<OidcDiscovery> = discover(config), mint?: MintChecks): Promise<SessionClaims | undefined> {
	// Outside the verification try: a failed discovery is an OUTAGE, never
	// a verdict on the token.
	const d = await discovery;
	let payload: JWTPayload;
	try {
		({ payload } = await jwtVerify(token, jwks(d), { issuer: config.issuer, audience: config.clientId, clockTolerance: 5, requiredClaims: ["sub", "exp"] }));
	} catch (error) {
		// A forged token bearing an unknown kid must not become a 503: the key
		// really is not published. A timeout, a non-200 or unparseable JWKS, or
		// fetch's own TypeError (connection refused, DNS) is the IdP being down.
		if (error instanceof errors.JWKSNoMatchingKey) return undefined;
		if (error instanceof errors.JOSEError && !(error instanceof errors.JWKSTimeout)) return undefined;
		throw new OidcUnavailableError("The identity provider could not be reached to verify the session.", error);
	}
	const sub = payload.sub;
	if (typeof sub !== "string" || !sub) return undefined;
	if (mint) {
		// Constant-time: a mismatching nonce must be indistinguishable from a
		// matching one to an observer timing the callback.
		if (typeof payload.nonce !== "string" || !equalStates(payload.nonce, mint.nonce)) return undefined;
		// The authorized party: when present it must be this client (a token
		// minted for another client in the same realm is not ours to accept).
		if (payload.azp !== undefined && payload.azp !== config.clientId) return undefined;
	}
	return {
		sub,
		exp: typeof payload.exp === "number" ? payload.exp : 0,
		email: typeof payload.email === "string" ? payload.email : undefined,
		name: typeof payload.name === "string" ? payload.name : undefined,
	};
}

type SessionVerifier = (token: string) => Promise<SessionClaims | undefined>;

let verifier: SessionVerifier | undefined;

/** Test seam: replace signature verification. Production always verifies. */
export function setSessionVerifierForTests(replacement: SessionVerifier | undefined): void {
	verifier = replacement;
}

/** The signed-in user a request's session cookie names, or undefined. Reads
 *  the fixed cookie and verifies it; rethrows identity-provider outages. */
export async function sessionClaims(request: Request, config: HostedConfig): Promise<SessionClaims | undefined> {
	const token = readCookie(request, config.cookieName);
	if (!token) return undefined;
	if (verifier) return verifier(token);
	return verifySessionToken(config, token);
}

export function readCookie(request: Request, name: string): string | undefined {
	for (const part of request.headers.get("cookie")?.split(";") ?? []) {
		const [key, ...rest] = part.trim().split("=");
		if (key === name) return rest.join("=");
	}
	return undefined;
}

// ─── the login transaction cookie ───────────────────────────────────────────
// state / PKCE verifier / nonce / returnTo must survive the round trip
// through the identity provider, and must be tamper-proof: an attacker who
// could set `state` could complete THEIR login in the victim's browser
// (login CSRF). Signed + encrypted with a process key, or the configured
// shared key for multi-replica deployments.

export interface LoginTransaction {
	state: string;
	verifier: string;
	nonce: string;
	returnTo: string;
}

export const TRANSACTION_COOKIE = "lh_oidc_tx";
const TRANSACTION_MAX_AGE = 600; // seconds — one round trip is seconds, not minutes

function stateKey(config: HostedConfig): Uint8Array {
	if (config.stateKey) return config.stateKey;
	const g = globalThis as typeof globalThis & { __lhOidcStateKey?: Uint8Array };
	return (g.__lhOidcStateKey ??= new Uint8Array(randomBytes(32)));
}

export async function sealTransaction(config: HostedConfig, transaction: LoginTransaction): Promise<string> {
	return new EncryptJWT({ ...transaction })
		.setProtectedHeader({ alg: "dir", enc: "A256GCM" })
		.setIssuedAt()
		.setExpirationTime(`${TRANSACTION_MAX_AGE}s`)
		.encrypt(stateKey(config));
}

/** The transaction the cookie carries, or undefined when absent, tampered
 *  with, expired, or sealed by another process. */
export async function openTransaction(config: HostedConfig, cookie: string | undefined): Promise<LoginTransaction | undefined> {
	if (!cookie) return undefined;
	try {
		// A compact JWE (EncryptJWT seals it with alg "dir"): open it with
		// jwtDecrypt — jwtVerify only accepts a JWS and would reject every
		// login. AES-256-GCM authenticates the sender AND hides the PKCE
		// verifier and nonce from the browser.
		const { payload } = await jwtDecrypt(cookie, stateKey(config), { clockTolerance: 5 });
		const { state, verifier, nonce, returnTo } = payload;
		if (typeof state !== "string" || typeof verifier !== "string" || typeof nonce !== "string" || typeof returnTo !== "string") return undefined;
		return { state, verifier, nonce, returnTo };
	} catch {
		return undefined;
	}
}

/** `returnTo` must be a same-origin path: starts with a single `/`, so no
 *  absolute URL, no protocol-relative `//host`, no backslash tricks. */
export function safeReturnTo(value: string | null | undefined): string {
	if (!value || !value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\") || value.includes("\\")) return "/";
	try {
		const url = new URL(value, "http://local.invalid");
		if (url.origin !== "http://local.invalid") return "/";
		return `${url.pathname}${url.search}${url.hash}`;
	} catch {
		return "/";
	}
}

export function newState(): string {
	return randomBytes(32).toString("base64url");
}

export function pkceChallenge(verifier: string): string {
	return createHash("sha256").update(verifier).digest("base64url");
}

export function equalStates(a: string, b: string): boolean {
	const left = Buffer.from(a);
	const right = Buffer.from(b);
	return left.length === right.length && timingSafeEqual(left, right);
}

export const LOGIN_COOKIE_OPTIONS = (secure: boolean) =>
	({
		httpOnly: true,
		secure,
		sameSite: "lax" as const,
		path: "/",
		maxAge: TRANSACTION_MAX_AGE,
	}) as const;
