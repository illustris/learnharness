import { handleChatRequest, withUser } from "@/src/server";

async function POST_handler(req: Request) {
	return handleChatRequest(req);
}

// Hosted mode: each handler runs inside the request's user scope (withUser
// reads the identity the proxy verified). Inert outside hosted mode.
export const POST = withUser(POST_handler);
