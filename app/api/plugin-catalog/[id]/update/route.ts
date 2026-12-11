import { communityPluginCatalog, withUser } from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
async function GET_handler(request: Request, context: { params: Promise<{ id: string }> }) {
	return communityPluginCatalog.updateSettings((await context.params).id, request);
}
async function PUT_handler(request: Request, context: { params: Promise<{ id: string }> }) {
	return communityPluginCatalog.setAutomaticUpdates((await context.params).id, request);
}
async function POST_handler(request: Request, context: { params: Promise<{ id: string }> }) {
	return communityPluginCatalog.stageUpdate((await context.params).id, request);
}

export const GET = withUser(GET_handler);
export const PUT = withUser(PUT_handler);
export const POST = withUser(POST_handler);
