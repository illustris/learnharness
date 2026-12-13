import { sessionResponse, withUser } from "@/src/server";

export const dynamic = "force-dynamic";

/** GET /api/auth/session — 200 {user, workspace?} or 401 {error:"Not signed in"}.
 *  Gated by the proxy like every other /api route: an expired session
 *  never reaches this handler (the gate answers the 401 itself). */
export const GET = withUser(() => sessionResponse(), { sessionAuth: true });
