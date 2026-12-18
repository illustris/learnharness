/**
 * THE COMPLETE OIDC FLOW, END TO END, against a REAL local OIDC provider.
 *
 * A loopback provider implements discovery, authorization (auto-approve),
 * token, JWKS and end-session. The app's actual handlers are driven the way a
 * browser would: login → provider → callback → session cookie → the gate
 * accepts it → logout ends both sessions. Nothing about the app's side is
 * stubbed: real PKCE, a real signed id_token, real JWKS verification.
 *
 * This is the strongest end-to-end check runnable without a Keycloak; the
 * messages are the standard ones a Keycloak emits.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { after, afterEach, before, beforeEach, describe, it, mock } from "node:test";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { NextRequest, type NextResponse } from "next/server";
import type { AddressInfo } from "node:net";

const APP = "http://localhost:3000";
const CLIENT_ID = "learnharness";

/** The provider's view of each login, keyed by state. */
interface Login { redirectUri: string; nonce: string; codeChallenge: string; sub: string }
const logins = new Map<string, Login>();
const codes = new Map<string, Login>();
let privateKey: CryptoKey;
/** The JWKS publishes the PUBLIC half; the private key signs. */
let publicJwk: JWK;
let issuer = "";
const revokedTokens = new Set<string>();
let renewable = false;
let renewals = 0;
let grant = "";
let refreshLifetime = 1800;
let failure: "reject" | "outage" | "different-user" | "wrong-azp" | "wrong-nonce" | "no-token" | undefined;
let issuedNonce = "";
let delayRenewal: (() => Promise<void>) | undefined;

function json(res: ServerResponse, status: number, body: unknown) {
	res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
	res.end(JSON.stringify(body));
}

async function provider(req: IncomingMessage, res: ServerResponse) {
	const url = new URL(req.url ?? "/", issuer);
	if (url.pathname === "/.well-known/openid-configuration") {
		return json(res, 200, {
			issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`,
			jwks_uri: `${issuer}/jwks`, end_session_endpoint: `${issuer}/logout`,
		});
	}
	if (url.pathname === "/jwks") return json(res, 200, { keys: [{ ...publicJwk, kid: "k1", use: "sig", alg: "RS256" }] });
	if (url.pathname === "/authorize") {
		// A real provider shows a consent page; this one approves immediately
		// and redirects back with a code — exactly the browser's journey.
		const login: Login = { redirectUri: url.searchParams.get("redirect_uri")!, nonce: url.searchParams.get("nonce")!, codeChallenge: url.searchParams.get("code_challenge")!, sub: url.searchParams.get("test_user") ?? "user-abc" };
		logins.set(url.searchParams.get("state")!, login);
		const code = randomBytes(16).toString("hex");
		codes.set(code, login);
		const back = new URL(login.redirectUri);
		back.searchParams.set("code", code);
		back.searchParams.set("state", url.searchParams.get("state")!);
		res.writeHead(302, { location: back.href, "cache-control": "no-store" });
		return res.end();
	}
	if (url.pathname === "/token" && req.method === "POST") {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const body = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
		if (body.get("grant_type") === "refresh_token") {
			renewals++;
			assert.equal(body.get("client_id"), CLIENT_ID);
			assert.equal(body.get("client_secret"), "synthetic-client");
			assert.equal(body.get("refresh_token"), grant);
			await delayRenewal?.();
			if (failure === "outage") return json(res, 503, { error: "temporarily_unavailable" });
			if (failure === "reject") return json(res, 400, { error: "invalid_grant" });
			if (failure === "no-token") return json(res, 200, { access_token: "fixture-only" });
			grant = randomBytes(32).toString("hex");
			const idToken = await new SignJWT({ sub: failure === "different-user" ? "user-other" : "user-abc",
				azp: failure === "wrong-azp" ? "other" : CLIENT_ID,
				...(failure === "wrong-nonce" ? { nonce: "wrong" } : renewals % 2 ? {} : { nonce: issuedNonce }) })
				.setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(issuer).setAudience(CLIENT_ID)
				.setIssuedAt().setExpirationTime(Math.floor(Date.now() / 1000) + 300).sign(privateKey);
			return json(res, 200, { id_token: idToken, refresh_token: grant, refresh_expires_in: refreshLifetime });
		}
		assert.equal(body.get("grant_type"), "authorization_code", "standard code exchange");
		assert.equal(body.get("client_id"), CLIENT_ID);
		const login = codes.get(body.get("code")!);
		assert.ok(login, "the code was issued by this provider");
		// PKCE is enforced by the provider: S256(verifier) must equal the challenge.
		const verifier = body.get("code_verifier")!;
		assert.equal(createHash("sha256").update(verifier).digest("base64url"), login.codeChallenge, "PKCE S256 verified");
		assert.equal(body.get("redirect_uri"), login.redirectUri, "same redirect_uri as the request");
		codes.delete(body.get("code")!);
		const now = Math.floor(Date.now() / 1000);
		const idToken = await new SignJWT({ sub: login.sub, nonce: login.nonce, email: "learner@example.com", name: "Ada Lovelace", azp: CLIENT_ID })
			.setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(issuer).setAudience(CLIENT_ID).setIssuedAt(now).setExpirationTime(now + 300).sign(privateKey);
		if (renewable) {
			grant = randomBytes(32).toString("hex");
			issuedNonce = login.nonce;
			return json(res, 200, { id_token: idToken, refresh_token: grant, refresh_expires_in: refreshLifetime });
		}
		return json(res, 200, { id_token: idToken, access_token: "at-" + randomBytes(8).toString("hex"), token_type: "Bearer", expires_in: 300 });
	}
	if (url.pathname === "/logout") {
		const hint = url.searchParams.get("id_token_hint");
		if (hint) revokedTokens.add(hint);
		const back = url.searchParams.get("post_logout_redirect_uri");
		res.writeHead(302, { location: back ?? "/", "cache-control": "no-store" });
		return res.end();
	}
	return json(res, 404, { error: "not_found" });
}

let server: Server;
let auth: typeof import("../src/server/hosted-auth.ts");
let proxyModule: typeof import("../proxy.ts");
let oidc: typeof import("../src/server/oidc.ts");

const root = mkdtempSync(join(tmpdir(), "learn-signin-"));
before(async () => {
	process.env.LH_DATA_DIR = root;
	delete process.env.LH_OIDC_STATE_KEY;
	const pair = await generateKeyPair("RS256");
	privateKey = pair.privateKey;
	publicJwk = await exportJWK(pair.publicKey);
	server = createServer(provider);
	const listening = Promise.withResolvers<void>();
	server.listen(0, "127.0.0.1", listening.resolve);
	await listening.promise;
	issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	process.env.LH_OIDC_ISSUER = issuer;
	process.env.LH_OIDC_CLIENT_ID = CLIENT_ID;
	process.env.LH_COOKIE_INSECURE = "1";
	delete process.env.LH_DESKTOP_SERVER;
	delete process.env.LH_DESKTOP_API_SECRET;
	auth = await import("../src/server/hosted-auth.ts");
	proxyModule = await import("../proxy.ts");
	oidc = await import("../src/server/oidc.ts");
});
after(() => new Promise<void>((resolve) => server.close(() => resolve())));
after(() => rmSync(root, { recursive: true, force: true }));

/** Follow a redirect the way a browser would, recording Set-Cookie. */
function follow(response: Response, jar: Map<string, string>): URL {
	for (const cookie of response.headers.getSetCookie?.() ?? []) {
		const [pair = "", ...attrs] = cookie.split(";");
		const at = pair.indexOf("=");
		if (at > 0) {
			const name = pair.slice(0, at);
			if (attrs.some((a) => a.trim().startsWith("Max-Age=0"))) jar.delete(name); else jar.set(name, pair.slice(at + 1));
		}
	}
	return new URL(response.headers.get("location")!, APP);
}
const cookieHeader = (jar: Map<string, string>) => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");

describe("the complete sign-in journey", () => {
	it("login → provider → callback mints a session the GATE accepts, for the signed-in user", async () => {
		const jar = new Map<string, string>();
		// 1. Anonymous page → the gate sends us to the login route, remembering the page.
		const anonymous = await proxyModule.proxy(new NextRequest(`${APP}/chat/abc?x=1`)) as NextResponse;
		assert.equal(anonymous.status, 307);
		const loginUrl = follow(anonymous, jar);
		assert.equal(loginUrl.pathname, "/api/auth/login");
		assert.equal(loginUrl.searchParams.get("returnTo"), "/chat/abc?x=1");

		// 2. Login route → 302 to the provider, sealing the transaction in a cookie.
		const login = await auth.hostedAuthLogin(new NextRequest(loginUrl.href));
		assert.equal(login.status, 302);
		const authorizeUrl = follow(login, jar);
		assert.equal(authorizeUrl.origin, issuer);
		assert.equal(authorizeUrl.pathname, "/authorize");
		assert.equal(authorizeUrl.searchParams.get("code_challenge_method"), "S256");
		assert.ok(jar.has("lh_oidc_tx"), "the transaction rides in an HttpOnly cookie");
		assert.match(login.headers.getSetCookie().join("\n"), /HttpOnly/i);

		// 3. Provider auto-approves → 302 back to the callback with code+state.
		const approved = await fetch(authorizeUrl.href, { redirect: "manual" });
		assert.equal(approved.status, 302);
		const callbackUrl = new URL(approved.headers.get("location")!);
		assert.equal(callbackUrl.pathname, "/api/auth/callback");

		// 4. The callback exchanges the code, verifies the id_token, mints the session.
		const callback = await auth.hostedAuthCallback(new NextRequest(callbackUrl.href, { headers: { cookie: cookieHeader(jar) } }));
		assert.equal(callback.status, 303);
		const landed = follow(callback, jar);
		assert.equal(landed.pathname, "/chat/abc", "returned to where we were going");
		assert.equal(landed.search, "?x=1");
		assert.ok(jar.has("lh_session"), "the session cookie is set");
		assert.equal(jar.has("lh_oidc_tx"), false, "the one-time transaction cookie is cleared");

		// 5. The GATE now accepts the request and hands the verified identity onward.
		const allowed = await proxyModule.proxy(new NextRequest(`${APP}/chat/abc`, { headers: { cookie: cookieHeader(jar) } })) as NextResponse;
		assert.equal(allowed.headers.get("x-middleware-next"), "1");
		assert.equal(allowed.headers.get("x-middleware-request-x-lh-user"), "user-abc");
		assert.equal(allowed.headers.get("x-middleware-request-x-lh-user-email"), "learner@example.com");
		assert.equal(allowed.headers.get("x-middleware-request-x-lh-user-name"), "Ada Lovelace");
		// The session cookie lives exactly as long as the token (seconds).
		const setCookie = callback.headers.getSetCookie().find((c) => c.startsWith("lh_session="))!;
		const maxAge = Number(/Max-Age=(\d+)/.exec(setCookie)?.[1]);
		assert.ok(maxAge > 0 && maxAge <= 300, `Max-Age is in seconds and bounded by the token (${maxAge})`);

		// Keep the jar for the sign-out test.
		signedInJar = jar;
	});

	it("a FORGED state cannot complete a login (login CSRF)", async () => {
		const jar = new Map<string, string>();
		const login = await auth.hostedAuthLogin(new NextRequest(`${APP}/api/auth/login?returnTo=%2F`));
		follow(login, jar);
		// An attacker-initiated code, presented with OUR transaction cookie.
		const callback = await auth.hostedAuthCallback(new NextRequest(`${APP}/api/auth/callback?code=stolen&state=not-our-state`, { headers: { cookie: cookieHeader(jar) } }));
		assert.equal(callback.status, 303);
		assert.equal(follow(callback, jar).pathname, "/api/auth/login", "sent back to start over — no session minted");
		assert.equal(jar.has("lh_session"), false);
	});

	it("sign-out clears the app session AND ends the provider session", async () => {
		const jar = signedInJar;
		assert.ok(jar, "the sign-in test ran first and left a session");
		const idToken = jar.get("lh_session")!;
		const logout = await auth.hostedAuthLogout(new NextRequest(`${APP}/api/auth/logout`, { headers: { cookie: cookieHeader(jar) } }));
		assert.equal(logout.status, 303);
		const target = follow(logout, jar);
		assert.equal(target.origin, issuer);
		assert.equal(target.pathname, "/logout");
		assert.equal(target.searchParams.get("id_token_hint"), idToken, "the provider is told which session to end");
		assert.equal(target.searchParams.get("post_logout_redirect_uri"), `${APP}/`);
		assert.equal(jar.has("lh_session"), false, "the app session is cleared");
		// Completing the provider's logout revokes the token there.
		await fetch(target.href, { redirect: "manual" });
		assert.ok(revokedTokens.has(idToken));
		// And the gate no longer accepts the (now absent) session.
		const refused = await proxyModule.proxy(new NextRequest(`${APP}/api/chats`, { headers: { cookie: "" } })) as NextResponse;
		assert.equal(refused.status, 401);
	});
});

/** The signed-in browser's cookies, carried from the sign-in test to sign-out. */
let signedInJar: Map<string, string> | undefined;

describe("renewable sign-ins", () => {
	let clock: number;
	beforeEach(() => {
		clock = Date.now();
		mock.method(Date, "now", () => clock);
		process.env.LH_OIDC_CLIENT_SECRET = "synthetic-client";
		renewable = true; renewals = 0; failure = undefined; delayRenewal = undefined;
		refreshLifetime = 1800;
	});
	afterEach(() => { mock.restoreAll(); });
	async function signIn() {
		const jar = new Map<string, string>();
		const authorize = follow(await auth.hostedAuthLogin(new NextRequest(`${APP}/api/auth/login`)), jar);
		const approved = await fetch(authorize, { redirect: "manual" });
		const callback = await auth.hostedAuthCallback(new NextRequest(approved.headers.get("location")!, { headers: { cookie: cookieHeader(jar) } }));
		follow(callback, jar);
		assert.ok(jar.has("lh_session"));
		const cookies = callback.headers.getSetCookie().join(";");
		assert.ok(!cookies.includes(grant));
		assert.match(cookies, /lh_session=lh1_[^;]+; Path=\/; Max-Age=2592000; HttpOnly; SameSite=Lax/);
		assert.match(cookies, /HttpOnly/);
		return { cookie: cookieHeader(jar) };
	}
	const gate = async (headers: Record<string, string>) => proxyModule.proxy(new NextRequest(`${APP}/api/chat`, {
		method: "POST", headers, body: JSON.stringify({ input: { type: "answer" } }),
	}));
	it("only an active check renews early; regular requests still renew on demand", async () => {
		const headers = await signIn();
		const check = (active: boolean) => proxyModule.proxy(new NextRequest(`${APP}/api/auth/session`, {
			headers: { ...headers, ...(active ? { "x-lh-active": "1" } : {}) },
		}));
		await check(true);
		clock += 240_000;
		await check(false);
		assert.equal(renewals, 0);
		await Promise.all([check(true), check(true)]);
		assert.equal(renewals, 1);
		clock += 90_000;
		assert.equal((await gate(headers)).status, 200);
		assert.equal(renewals, 1);
	});
	it("read-only background traffic cannot extend idle expiry; active use cannot exceed the hard limit", async () => {
		const day = 86_400_000;
		refreshLifetime = 7 * 86_400;
		const passive = await signIn();
		clock += 6 * day;
		assert.equal((await proxyModule.proxy(new NextRequest(`${APP}/api/chats`, { headers: passive }))).status, 200);
		clock += day;
		assert.equal((await gate(passive)).status, 401);
		const active = await signIn();
		for (let n = 0; n < 4; n++) {
			clock += 6 * day;
			assert.equal((await gate(active)).status, 200);
		}
		clock += 6 * day;
		assert.equal((await gate(active)).status, 401);
	});
	it("an expired answer and concurrent reads share one renewal without replay; rotation and logout work", async () => {
		const headers = await signIn();
		assert.equal((await gate(headers)).status, 200);
		assert.equal(renewals, 0);
		clock += 301_000;
		const responses = await Promise.all([gate(headers), gate(headers), proxyModule.proxy(new NextRequest(`${APP}/api/chats`, { headers }))]);
		for (const response of responses) assert.equal(response.headers.get("x-middleware-request-x-lh-user"), "user-abc");
		assert.equal(renewals, 1);
		assert.equal((await gate({ ...headers, "x-lh-workspace": "different-account" })).status, 401);
		clock += 301_000;
		assert.equal((await gate(headers)).status, 200);
		assert.equal(renewals, 2, "uses the newly rotated grant");
		await auth.hostedAuthLogout(new NextRequest(`${APP}/api/auth/logout`, { headers }));
		assert.equal((await gate(headers)).status, 401);
	});
	it("the streamed document handler shares renewal with the gate and preserves the request body", async () => {
		const { hostedRouteUser } = await import("../src/server/request-user.ts");
		const headers = await signIn();
		clock += 301_000;
		const upload = new Request(`${APP}/api/document`, { method: "POST", headers, body: "synthetic document" });
		const [user, response] = await Promise.all([hostedRouteUser(upload), gate(headers)]);
		assert.ok(!(user instanceof Response));
		assert.equal(user.sub, "user-abc");
		assert.equal(response.status, 200);
		assert.equal(renewals, 1);
		assert.equal(await upload.text(), "synthetic document");
		const stale = await proxyModule.proxy(new NextRequest(`${APP}/api/events?workspace=other`, { headers }));
		assert.equal(stale.status, 401);
	});
	for (const problem of ["reject", "different-user", "wrong-azp", "wrong-nonce", "no-token"] as const) {
		it(`requires a new sign-in on ${problem} without running the answer`, async () => {
			const headers = await signIn();
			clock += 301_000; failure = problem;
			assert.equal((await gate(headers)).status, 401);
			assert.equal((await gate(headers)).status, 401);
			assert.equal(renewals, 1);
		});
	}
	it("a temporary outage does not discard the grant or pass an expired user", async () => {
		const headers = await signIn();
		clock += 301_000; failure = "outage";
		assert.equal((await gate(headers)).status, 503);
		failure = undefined;
		assert.equal((await gate(headers)).status, 200);
		clock += 1801_000;
		assert.equal((await gate(headers)).status, 401);
		assert.equal(renewals, 2);
	});
	it("a pending renewal cannot restore a logged-out session", async () => {
		const headers = await signIn();
		clock += 301_000;
		const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
		delayRenewal = () => { started.resolve(); return finish.promise; };
		const response = gate(headers);
		await started.promise;
		await auth.hostedAuthLogout(new NextRequest(`${APP}/api/auth/logout`, { headers }));
		finish.resolve();
		assert.equal((await response).status, 401);
		assert.equal((await gate(headers)).status, 401);
	});
});
