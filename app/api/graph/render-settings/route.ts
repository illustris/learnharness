/**
 * GET/PUT /api/graph/render-settings — server persistence for the graph
 * view's rendering controls (node/edge/arrow/label sizes, the label-zoom
 * threshold, the cluster-labels toggle). The file lives at
 * data/render-settings.json (config.renderSettingsFile()).
 *
 *   GET → 200 {settings} once saved, 200 null on first boot (client keeps
 *         in-memory defaults until the user changes something).
 *   PUT → 200 {settings} (the sanitized copy actually persisted — the
 *         client may echo it to stay honest with clamped values).
 *
 * Every body is passed through sanitizeRenderSettings (src/core) before
 * touching disk: garbage clamps or falls back to defaults, never throws.
 */
import { readRenderSettings, writeRenderSettings, withUser } from "@/src/server";

export const dynamic = "force-dynamic";

async function GET_handler() {
	return Response.json(readRenderSettings());
}

async function PUT_handler(request: Request) {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "invalid JSON body" }, { status: 400 });
	}
	return Response.json(writeRenderSettings(body));
}

// Hosted mode: each handler runs inside the request's user scope (withUser
// reads the identity the proxy verified). Inert outside hosted mode.
export const GET = withUser(GET_handler);
export const PUT = withUser(PUT_handler);
