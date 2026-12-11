/**
 * GET /api/search — the search engines' status (search wave, 2026-09-20):
 * the honest availability signal the settings UI explains from (the
 * gray-out affordance) and any client surface can read.
 *
 * { available, engine, reason } — never a key, never a secret: `engine` is
 * the ACTIVE engine when live (auto-detection or the explicit pin), and
 * `reason` is the one-line state explanation (missing search API key or
 * pinned-engine-key-missing case).
 */

import { searchStatus, withUser } from "@/src/server";

export const dynamic = "force-dynamic";

async function GET_handler() {
	return Response.json(searchStatus());
}

// Hosted mode: each handler runs inside the request's user scope (withUser
// reads the identity the proxy verified). Inert outside hosted mode.
export const GET = withUser(GET_handler);
