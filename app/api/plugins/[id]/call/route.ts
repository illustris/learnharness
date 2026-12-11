import { pluginTransport, withUser } from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
async function POST_handler(request: Request, context: { params: Promise<{ id: string }> }) {
	return pluginTransport.call((await context.params).id, request);
}

// Hosted mode: each handler runs inside the request's user scope (withUser
// reads the identity the proxy verified). Inert outside hosted mode.
export const POST = withUser(POST_handler);
