import { antigravityInstallationResponse, withUser } from "@/src/server";

/** Installation/version only; never reads auth status or makes a model request. */
async function GET_handler(request: Request) {
	return antigravityInstallationResponse(request);
}

export const GET = withUser(GET_handler);
