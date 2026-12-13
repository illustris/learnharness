/**
 * The hosted gate (multi-user wave): with LH_OIDC_ISSUER set, the proxy
 * refuses every page and /api route without a verified session, hands the
 * verified user to handlers in x-lh-user* headers (which it strips from the
 * incoming request first), and lets exactly the three auth routes through.
 * Session verification is stubbed — signature verification is covered by
 * tests/oidc.test.ts; this file is about the GATE's decisions.
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { NextRequest, type NextResponse } from "next/server";
import { proxy, config } from "../proxy.ts";
import { OidcUnavailableError } from "../src/server/oidc.ts";
import { setSessionVerifierForTests } from "../src/server/hosted-sessions.ts";
import { NOT_SIGNED_IN } from "../src/server/request-user.ts";

const issuer = "http://localhost:8080/realms/lh";
const browserEnv = { LH_DESKTOP_SERVER: undefined, LH_DESKTOP_API_SECRET: undefined, LH_ALLOWED_HOSTS: undefined };

async function withEnv<T>(values: Record<string, string | undefined>, run: () => T | Promise<T>): Promise<T> {
	const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
	for (const [key, value] of Object.entries(values)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return await run();
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

const hosted = { ...browserEnv, LH_OIDC_ISSUER: issuer, LH_OIDC_CLIENT_ID: "learnharness" };

const req = (path: string, init: { method?: string; headers?: Record<string, string> } = {}) =>
	new NextRequest(`http://localhost:3000${path}`, init);

const gate = (path: string, init?: Parameters<typeof req>[1]) => proxy(req(path, init)) as Promise<NextResponse>;

afterEach(() => setSessionVerifierForTests(undefined));

describe("hosted gate", () => {
	it("an /api request without a session is 401 with the fixed body and no-store", async () => {
		await withEnv(hosted, async () => {
			setSessionVerifierForTests(async () => undefined);
			const res = await gate("/api/chats");
			assert.equal(res.status, 401);
			assert.deepEqual(await res.json(), { error: NOT_SIGNED_IN });
			assert.equal(res.headers.get("cache-control"), "no-store");
		});
	});

	it("a page without a session redirects to the login route with an encoded returnTo", async () => {
		await withEnv(hosted, async () => {
			setSessionVerifierForTests(async () => undefined);
			const res = await gate("/chat/new?mode=practice");
			assert.equal(res.status, 307);
			const location = new URL(res.headers.get("location")!);
			assert.equal(location.pathname, "/api/auth/login");
			assert.equal(location.searchParams.get("returnTo"), "/chat/new?mode=practice");
		});
	});

	it("a valid session passes the user to the handler in headers the client cannot forge", async () => {
		await withEnv(hosted, async () => {
			// Only the "good" token's user carries email/name; the other is bare, so
			// the test can prove absent claims yield ABSENT headers, not stale ones.
			setSessionVerifierForTests(async (token) => token === "good"
				? { sub: "user-1", exp: 9999999999, email: "u1@example.com", name: "User One" }
				: { sub: "user-2", exp: 9999999999 });
			const res = await gate("/api/chats", { headers: { cookie: "lh_session=good", "x-lh-user": "evil" } });
			assert.equal(res.headers.get("x-middleware-next"), "1", "passes through");
			// Next serializes request-header overrides onto the response as
			// x-middleware-request-<name>; that is what the handler receives.
			const overrideList = (res.headers.get("x-middleware-override-headers") ?? "").split(",").filter(Boolean);
			assert.ok(overrideList.includes("x-lh-user"), `overridden: ${overrideList}`);
			assert.equal(res.headers.get("x-middleware-request-x-lh-user"), "user-1", "the client-supplied identity is overwritten");
			assert.equal(res.headers.get("x-middleware-request-x-lh-user-email"), "u1@example.com");
			assert.equal(res.headers.get("x-middleware-request-x-lh-user-name"), "User One");
			// A second user on the same path gets their OWN identity — nothing is cached across requests.
			const other = await gate("/api/chats", { headers: { cookie: "lh_session=other" } });
			assert.equal(other.headers.get("x-middleware-request-x-lh-user"), "user-2");
			assert.equal(other.headers.get("x-middleware-request-x-lh-user-email"), null, "no email claim → header absent, not stale");
		});
	});

	it("the three auth routes are public; the session probe is NOT", async () => {
		await withEnv(hosted, async () => {
			setSessionVerifierForTests(async () => undefined);
			for (const path of ["/api/auth/login", "/api/auth/callback", "/api/auth/logout"]) {
				const res = await gate(path);
				assert.equal(res.headers.get("x-middleware-next"), "1", path);
			}
			assert.equal((await gate("/api/auth/session")).status, 401);
		});
	});

	it("an identity-provider outage is 503, never 'signed out'", async () => {
		await withEnv(hosted, async () => {
			setSessionVerifierForTests(async () => { throw new OidcUnavailableError("down", undefined); });
			const res = await gate("/api/chats", { headers: { cookie: "lh_session=x" } });
			assert.equal(res.status, 503);
		});
	});

	it("outside hosted mode nothing changes: pages pass, the API gate is the browser one", async () => {
		await withEnv(browserEnv, async () => {
			const page = await gate("/chat/new");
			assert.equal(page.headers.get("x-middleware-next"), "1");
			const api = await gate("/api/chats");
			assert.equal(api.headers.get("x-middleware-next"), "1");
		});
	});

	it("the matcher covers pages and /api, not Next's static assets", async () => {
		const { unstable_doesMiddlewareMatch: matches } = await import("next/experimental/testing/server");
		const hit = (path: string) => matches({ config, nextConfig: {}, url: `http://localhost${path}` });
		for (const path of ["/", "/chat/new", "/chat/abc", "/api", "/api/chats", "/api/auth/session"]) assert.equal(hit(path), true, path);
		for (const path of ["/_next/static/chunk.js", "/_next/image/x.png", "/favicon.ico"]) assert.equal(hit(path), false, path);
	});
});
