import { loadOperatorModels, modelCatalog, refreshConnectionCatalog, refreshModelCatalog, refreshOperatorCatalog, withUser } from "@/src/server";
import type { ModelCatalogRefreshResponse } from "@/src/core";

const headers = { "Cache-Control": "no-store" };

/**
 * The model picker's data (model-control wave): pi-ai's configured-provider
 * catalog as client-safe DTOs — id/name/cost/context/modality plus each
 * model's supported thinking levels. Reads bundled and locally saved
 * metadata; the existing connection catalogs still refresh independently.
 */
async function GET_handler() {
	await refreshConnectionCatalog();
	return Response.json(modelCatalog(), { headers });
}

/** Only this explicit action may contact pi.dev. The API Proxy guards it. */
async function POST_handler() {
	let outcome: ModelCatalogRefreshResponse["outcome"];
	try {
		await refreshOperatorCatalog();
		outcome = (loadOperatorModels()?.allowUserModels ?? true) === true ? await refreshModelCatalog() : "no-providers";
	}
	catch { return Response.json({ error: "Model catalog refresh failed" }, { status: 502, headers }); }
	return Response.json({ outcome, catalog: modelCatalog() } satisfies ModelCatalogRefreshResponse, { headers });
}

// Hosted mode: each handler runs inside the request's user scope (withUser
// reads the identity the proxy verified). Inert outside hosted mode.
export const GET = withUser(GET_handler);
export const POST = withUser(POST_handler);
