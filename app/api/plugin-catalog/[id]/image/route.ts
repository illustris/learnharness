import { communityPluginCatalog, withUser } from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
async function GET_handler(request: Request, context: { params: Promise<{ id: string }> }) {
	return communityPluginCatalog.readmeImage((await context.params).id, request);
}

// Hosted mode: each handler runs inside the request's user scope (withUser
// reads the identity the proxy verified). Inert outside hosted mode.
export const GET = withUser(GET_handler);
