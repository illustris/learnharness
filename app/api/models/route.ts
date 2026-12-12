import { loadOperatorModels, modelCatalogHttp, refreshOperatorCatalog, refreshConnectionCatalog, refreshModelCatalog, withUser } from "@/src/server";
import type { ModelCatalogHttpRefreshResponse } from "@/src/core";

const headers = { "Cache-Control": "no-store" };

/**
 * The model picker's data (model-control wave): pi-ai's configured-provider
 * catalog as client-safe DTOs — id/name/cost/context/modality plus each
 * model's supported thinking levels. Reads bundled and locally saved
 * metadata; the existing connection catalogs still refresh independently.
 */
async function GET_handler() {
	// This response already refreshes its catalog readers. Still publish connection
	// status/authority changes, but don't invalidate the read that requested them.
	await refreshConnectionCatalog(undefined, { notifyCatalogReaders: false });
	return Response.json(modelCatalogHttp(), { headers });
}

/** Only this explicit action may contact pi.dev. The API Proxy guards it. */
async function POST_handler() {
	let outcome: ModelCatalogHttpRefreshResponse["outcome"];
	try {
		await refreshOperatorCatalog();
		outcome = (loadOperatorModels()?.allowUserModels ?? true) === true ? await refreshModelCatalog() : "no-providers";
	}
	catch { return Response.json({ error: "Model catalog refresh failed" }, { status: 502, headers }); }
	return Response.json({ outcome, catalog: modelCatalogHttp() } satisfies ModelCatalogHttpRefreshResponse, { headers });
}

// Hosted mode: each handler runs inside the request's user scope (withUser
// reads the identity the proxy verified). Inert outside hosted mode.
export const GET = withUser(GET_handler);
export const POST = withUser(POST_handler);
