import { pluginTransport, withUser } from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
async function GET_handler(_request: Request, context: { params: Promise<{ id: string; file: string[] }> }) {
	const { id, file } = await context.params;
	return pluginTransport.asset(id, file);
}

// Hosted mode: each handler runs inside the request's user scope (withUser
// reads the identity the proxy verified). Inert outside hosted mode.
export const GET = withUser(GET_handler);
