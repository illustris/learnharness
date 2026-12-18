/**
 * OIDC verification against a REAL locally-served identity provider
 * (multi-user wave): an RSA key published at a JWKS URL, tokens signed with
 * it. Pins the ERROR LAW — an invalid token is "signed out" (undefined),
 * an unreachable provider is an outage (throws) — and the login-transaction
 * cookie's tamper resistance.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { after, before, describe, it } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { HostedConfig } from "../src/server/hosted-config.ts";
import {
	discover,
	equalStates,
	openTransaction,
	OidcUnavailableError,
	pkceChallenge,
	safeReturnTo,
	sealTransaction,
	verifySessionToken,
	type OidcDiscovery,
} from "../src/server/oidc.ts";

/** A fake identity provider: serves discovery and a JWKS; can be made unreachable. */
let issuerOrigin = "";
let server: Server;
let jwksBody: unknown;
let discoveryBody: OidcDiscovery;
let failAll = false;
const seen: string[] = [];
let sign: (claims: Record<string, unknown>, key?: CryptoKey, kid?: string) => Promise<string>;

before(async () => {
	const { publicKey, privateKey } = await generateKeyPair("RS256");
	const jwk = { ...(await exportJWK(publicKey)), kid: "k1", use: "sig", alg: "RS256" };
	jwksBody = { keys: [jwk] };
	server = createServer((req: IncomingMessage, res: ServerResponse) => {
		seen.push(`${req.method} ${req.url}`);
		if (failAll) { req.socket.destroy(); return; }
		const body = req.url === "/.well-known/openid-configuration" ? discoveryBody
			// A second realm whose document claims a DIFFERENT issuer: exercises the
			// "never trust the document over the configuration" check.
			: req.url === "/other-realm/.well-known/openid-configuration" ? { ...discoveryBody, issuer: "https://someone-else.example" }
			// The JWKS at two paths: the main one, and a "recovery" one the outage
			// test forces a fetch against (it serves real keys once the provider is back).
			: req.url === "/protocol/openid-connect/certs" || req.url === "/certs-down" ? jwksBody : undefined;
		res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
		res.end(JSON.stringify(body ?? {}));
	});
	const listening = Promise.withResolvers<void>();
	server.listen(0, "127.0.0.1", listening.resolve);
	await listening.promise;
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("no address");
	issuerOrigin = `http://127.0.0.1:${address.port}`;
	discoveryBody = {
		issuer: issuerOrigin,
		authorization_endpoint: `${issuerOrigin}/auth`,
		token_endpoint: `${issuerOrigin}/token`,
		jwks_uri: `${issuerOrigin}/protocol/openid-connect/certs`,
	};
	sign = (claims, key = privateKey, kid = "k1") => new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid }).sign(key);
});
after(() => new Promise<void>((resolve) => server.close(() => resolve())));

const config = (overrides: Partial<HostedConfig> = {}): HostedConfig => ({
	issuer: issuerOrigin,
	clientId: "learnharness",
	redirectPath: "/api/auth/callback",
	cookieName: "lh_session",
	cookieSecure: false,
	...overrides,
});

const now = () => Math.floor(Date.now() / 1000);
const validClaims = () => ({ sub: "user-1", email: "u1@example.com", name: "User One", exp: now() + 600, iat: now(), aud: "learnharness", iss: issuerOrigin });

describe("discover", () => {
	it("fetches the document once and caches it per issuer", async () => {
		seen.length = 0;
		const [a, b] = await Promise.all([discover(config()), discover(config())]);
		assert.equal(a.token_endpoint, `${issuerOrigin}/token`);
		assert.equal(b, a, "same cached object");
		assert.equal(seen.filter((s) => s.endsWith("openid-configuration")).length, 1);
	});

	it("rejects a document whose issuer is not the configured one", async () => {
		// Same server (reachable), but configured for an issuer path it does not serve.
		await assert.rejects(discover(config({ issuer: `${issuerOrigin}/other-realm` })), /reports issuer/);
	});
});

describe("verifySessionToken — the error law", () => {
	it("accepts a correctly signed token and returns its claims", async () => {
		const claims = await verifySessionToken(config(), await sign(validClaims()));
		assert.deepEqual(claims, { sub: "user-1", exp: validClaims().exp, email: "u1@example.com", name: "User One" });
	});

	it("a wrong audience, a wrong issuer, an expired token, or a forged signature all mean signed out", async () => {
		const other = await generateKeyPair("RS256");
		const cases: [string, () => Promise<string>][] = [
			["audience", async () => sign({ ...validClaims(), aud: "somebody-else" })],
			["issuer", async () => sign({ ...validClaims(), iss: "https://evil.example" })],
			["expired", async () => sign({ ...validClaims(), exp: now() - 60 })],
			["forged signature (unknown key)", async () => sign(validClaims(), other.privateKey, "k1")],
			["kid not in the JWKS", async () => sign(validClaims(), other.privateKey, "nope")],
			["unsigned garbage", async () => "not.a.jwt"],
		];
		for (const [label, mint] of cases) {
			assert.equal(await verifySessionToken(config(), await mint()), undefined, label);
		}
	});

	it("an unreachable JWKS is an OUTAGE, never a verdict on the token", async () => {
		// A FRESH jwks_uri forces jose to fetch: once it has cached a key set it
		// never returns to the network for it, which is correct (cached keys stay
		// valid) but would make this test a no-op on the shared discovery document.
		const token = await sign(validClaims());
		const discovery = discover(config()).then((d) => ({ ...d, jwks_uri: `${issuerOrigin}/certs-down` }));
		failAll = true;
		try {
			await assert.rejects(verifySessionToken(config(), token, discovery), (error: unknown) => error instanceof OidcUnavailableError);
		} finally {
			failAll = false;
		}
		// …and the same token verifies again once the provider is back.
		assert.equal((await verifySessionToken(config(), token, discovery))?.sub, "user-1");
	});

	it("an unreachable discovery endpoint is an outage too", async () => {
		// A port that was open and is now closed: the OS refuses the connection.
		// (Port 9 would not do — fetch itself refuses that port before connecting.)
		const closed = createServer();
		const listening = Promise.withResolvers<void>();
		closed.listen(0, "127.0.0.1", listening.resolve);
		await listening.promise;
		const address = closed.address();
		if (!address || typeof address === "string") throw new Error("no address");
		await new Promise<void>((resolve) => closed.close(() => resolve()));
		await assert.rejects(verifySessionToken(config({ issuer: `http://127.0.0.1:${address.port}` }), "x.y.z"));
	});
});

describe("mint checks", () => {
	it("the nonce must match the one this login generated", async () => {
		const withNonce = await sign({ ...validClaims(), nonce: "n-1" });
		assert.equal((await verifySessionToken(config(), withNonce, undefined, { nonce: "n-1" }))?.sub, "user-1");
		assert.equal(await verifySessionToken(config(), withNonce, undefined, { nonce: "n-2" }), undefined, "a token minted for another login is refused");
		assert.equal(await verifySessionToken(config(), await sign(validClaims()), undefined, { nonce: "n-1" }), undefined, "a token with no nonce is refused");
	});

	it("a present azp must be this client", async () => {
		const ours = await sign({ ...validClaims(), nonce: "n", azp: "learnharness" });
		const theirs = await sign({ ...validClaims(), nonce: "n", azp: "other-client" });
		assert.equal((await verifySessionToken(config(), ours, undefined, { nonce: "n" }))?.sub, "user-1");
		assert.equal(await verifySessionToken(config(), theirs, undefined, { nonce: "n" }), undefined);
	});
});

describe("the login-transaction cookie", () => {
	const tx = { state: "s".repeat(10), verifier: "v".repeat(10), nonce: "n".repeat(10), returnTo: "/chat/abc" };

	it("round-trips through seal → open, encrypted (not merely signed)", async () => {
		const cookie = await sealTransaction(config(), tx);
		assert.deepEqual(await openTransaction(config(), cookie), tx);
		assert.equal(cookie.split(".").length, 5, "a compact JWE");
		// The contents are confidential: the plaintext (state, the PKCE
		// verifier, the nonce) must not be recoverable from the cookie.
		assert.equal(cookie.includes(tx.verifier), false);
		assert.equal(cookie.includes(tx.state), false);
	});

	it("cannot be opened by a process holding a different state key, nor after tampering", async () => {
		const key = new Uint8Array(createHash("sha256").update("shared key").digest());
		const otherKey = new Uint8Array(createHash("sha256").update("another key").digest());
		const cookie = await sealTransaction({ ...config(), stateKey: key }, tx);
		const tampered = `${cookie.slice(0, -3)}aaa`;
		assert.notEqual(tampered, cookie);
		assert.equal(await openTransaction({ ...config(), stateKey: key }, tampered), undefined, "tampered");
		assert.equal(await openTransaction({ ...config(), stateKey: otherKey }, cookie), undefined, "another process's key");
		assert.deepEqual(await openTransaction({ ...config(), stateKey: key }, cookie), tx, "the sealing process opens it");
		assert.equal(await openTransaction(config(), undefined), undefined, "no cookie");
	});

	it("returnTo admits only same-origin paths", () => {
		assert.equal(safeReturnTo("/chat/new?mode=practice"), "/chat/new?mode=practice");
		assert.equal(safeReturnTo(undefined), "/");
		assert.equal(safeReturnTo(""), "/");
		assert.equal(safeReturnTo("https://evil.example"), "/");
		assert.equal(safeReturnTo("//evil.example/x"), "/");
		assert.equal(safeReturnTo("/chat/..//other.example/"), "/");
		assert.equal(safeReturnTo("/chat/one?mode=practice#reply"), "/chat/one?mode=practice#reply");
		assert.equal(safeReturnTo("/\\evil.example"), "/");
		// Dot-segments are normalized by the URL parser and stay same-origin: safe.
		assert.equal(safeReturnTo("/chat/../../etc"), "/etc");
	});

	it("state comparison is exact and length-safe; the PKCE challenge is S256", async () => {
		assert.equal(equalStates("abc", "abc"), true);
		assert.equal(equalStates("abc", "abd"), false);
		assert.equal(equalStates("abc", "abcd"), false);
		assert.equal(equalStates("", ""), true);
		assert.equal(pkceChallenge("verifier"), createHash("sha256").update("verifier").digest("base64url"));
	});
});
