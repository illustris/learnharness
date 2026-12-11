import { claudeCodeInstallationResponse, withUser } from "@/src/server";

/** Installation/version only; never reads auth status or makes a model request. */
async function GET_handler(request: Request) {
	return claudeCodeInstallationResponse(request);
}

// Hosted mode: each handler runs inside the request's user scope (withUser
// reads the identity the proxy verified). Inert outside hosted mode.
export const GET = withUser(GET_handler);
