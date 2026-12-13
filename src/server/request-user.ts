/**
 * THE IDENTITY SEAM (hosted multi-user wave): the one place a request's
 * user is read and the one place a user scope is entered.
 *
 * The proxy (proxy.ts) is the ONLY writer of the x-lh-user* headers — it
 * strips whatever the client sent and sets them from the verified session
 * — and overwrites the request headers for every downstream handler. So a
 * handler reading them here can trust them. A missing header means the
 * request never passed the gate (a non-hosted deployment, or a route that
 * bypasses the proxy): desktop and plain dev then run as the single local
 * user, exactly as before; in hosted mode that is a wiring bug and throws.
 */

import { ensureRecovered } from './learning-archives/recovery.ts';
import { waitForArchiveCut, withWorkspaceUse, WorkspaceError } from '../core/workspace-use.ts';
import { headers } from "next/headers";
import { currentUser, LOCAL_USER, runAs, type RequestUser } from "../core/user-context.ts";
import { apiRequestRefusal } from "./desktop-access.ts";
import { hostedConfig, hostedMode } from "./hosted-config.ts";
import { OidcUnavailableError, type SessionClaims } from "./oidc.ts";
import { currentWorkspaceBinding, sessionClaims } from "./hosted-sessions.ts";

export { currentUser, runAs, type RequestUser } from "../core/user-context.ts";

/** The header names the proxy sets. Also the client-supplied names it
 *  strips before setting them. */
export const USER_HEADERS = ["x-lh-user", "x-lh-user-email", "x-lh-user-name"] as const;

export const NOT_SIGNED_IN = "Not signed in";

/** Test seam (the setSessionVerifierForTests idiom): supply the identity the
 *  proxy would have verified, so a test can drive a withUser-wrapped route in
 *  HOSTED mode without a Next request context. Production never sets it; the
 *  hosted-mode refusal below stays exactly as strict. */
let testUser: RequestUser | undefined;
export function setRequestUserForTests(user: RequestUser | undefined): void {
	testUser = user;
}

export async function requestUser(): Promise<RequestUser> {
	if (testUser) return testUser;
	let sub: string | null;
	let optional: (name: string) => string | undefined;
	try {
		const h = await headers();
		sub = h.get("x-lh-user");
		optional = (name: string): string | undefined => {
			const value = h.get(name);
			return value ? value : undefined;
		};
	} catch (error) {
		// No request scope at all: the handler was invoked outside a Next
		// request (tests drive route handlers directly). That is only ever the
		// single local user, and only legitimate where no gate is configured.
		if (hostedMode() || !isOutsideRequestScope(error)) throw error;
		return LOCAL_USER;
	}
	if (sub === null || sub === "") {
		// Inside a request with no identity header: the proxy sets one for
		// every hosted request, so in hosted mode this never passed the gate.
		if (hostedMode()) throw new Error("No user scope");
		return LOCAL_USER;
	}
	return { sub, email: optional("x-lh-user-email"), name: optional("x-lh-user-name") };
}

/** Next's own error for reading a request-scoped API with no request. */
function isOutsideRequestScope(error: unknown): boolean {
	return error instanceof Error && /outside a request scope|headers was called/i.test(error.message);
}

/** A Next route handler as the wrappers accept it: it declares its own
 *  context type and may require it. */
type RouteHandler<Ctx = unknown> = (request: Request, context: Ctx) => Promise<Response> | Response;
/** What the wrappers EXPORT: the same handler with both parameters
 *  optional, so callers that pass none (tests, context-free handlers like
 *  GET()) are valid — requestUser() reads Next's request context, not the
 *  request argument. Next itself always passes both. */
type WrappedRouteHandler<Ctx> = (request?: Request, context?: Ctx) => Promise<Response>;

/** Enter the request's user scope for one route handler. Applied
 *  mechanically to every route; inert outside hosted mode. */
type Admission = { archive?: boolean; sessionAuth?: boolean };
async function admitted(request: Request | undefined, fn: () => Response | Promise<Response>, options: Admission = {}) {
	if (options.sessionAuth) return fn();
	try {
		await ensureRecovered();
		if (options.archive) return await fn();
		if (!request || request.method === 'GET' || request.method === 'HEAD') await waitForArchiveCut();
		return await withWorkspaceUse(fn);
	} catch (error) {
		if (!(error instanceof WorkspaceError)) throw error;
		return Response.json({ code: error.code, error: error.message }, { status: error.status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
	}
}
export function withUser<Ctx = unknown>(handler: RouteHandler<Ctx>, options?: Admission): WrappedRouteHandler<Ctx> {
	return async (request, context) => runAs(await requestUser(), () => admitted(request, () => handler(request as Request, context as Ctx), options));
}

type PageComponent<Props> = (props: Props) => Promise<React.ReactNode> | React.ReactNode;

/** The page twin of withUser. A page's render runs AFTER the proxy, in its
 *  own async context — the proxy's scope is not visible here — so the user
 *  is re-read from the headers the proxy set. */
export function withUserPage<Props>(page: PageComponent<Props>): PageComponent<Props> {
	return async (props) => runAs(await requestUser(), async () => {
		await ensureRecovered();
		await waitForArchiveCut();
		return withWorkspaceUse(() => page(props));
	});
}

/** GET /api/auth/session: who the browser is signed in as (the sidebar's
 *  user chip and the session-expiry probe both read this). */
export async function sessionResponse(): Promise<Response> {
	const user = currentUser();
	if (!user) return Response.json({ error: NOT_SIGNED_IN }, { status: 401, headers: { "Cache-Control": "no-store" } });
	return Response.json(
		{ user: { sub: user.sub, email: user.email, name: user.name }, workspace: currentWorkspaceBinding() },
		{ headers: { "Cache-Control": "no-store" } },
	);
}

/** The verdict for the ONE route that bypasses the proxy (the streamed
 *  plugin document route — Next truncates a cloned Proxy body): the
 *  proxy's decision, reproduced. Either the refusing Response, or the
 *  verified user the caller MUST then enter with runAs before touching
 *  any user data. Outside hosted mode: the legacy apiRequestRefusal, and
 *  the fixed local user. */
export async function hostedRouteUser(request: Request): Promise<RequestUser | Response> {
	const config = hostedConfig();
	const error = apiRequestRefusal(request);
	if (error) return Response.json({ error }, { status: 403, headers: { "Cache-Control": "no-store" } });
	if (!config) return LOCAL_USER;
	let claims: SessionClaims | undefined;
	try {
		claims = await sessionClaims(request, config);
	} catch (cause) {
		if (cause instanceof OidcUnavailableError) {
			console.error("[auth] identity provider unavailable");
			return new Response("Sign-in is temporarily unavailable. Try again shortly.", { status: 503, headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" } });
		}
		throw cause;
	}
	if (!claims) return Response.json({ error: NOT_SIGNED_IN }, { status: 401, headers: { "Cache-Control": "no-store" } });
	return { sub: claims.sub, email: claims.email, name: claims.name };
}

/** withRoutedUser's export: the REQUEST stays required (the gate reads the
 *  request's own cookie and origin headers — unlike withUser, which reads
 *  Next's request context); only the context is optional. */
type RoutedRouteHandler<Ctx> = (request: Request, context?: Ctx) => Promise<Response>;

/** Run one route handler under the proxy-less gate: refuse, or enter the
 *  verified user's scope. This is withUser's twin for the document route. */
export function withRoutedUser<Ctx = unknown>(handler: RouteHandler<Ctx>): RoutedRouteHandler<Ctx> {
	return async (request, context) => {
		const user = await hostedRouteUser(request);
		if (user instanceof Response) return user;
		return runAs(user, () => admitted(request, () => handler(request, context as Ctx)));
	};
}
