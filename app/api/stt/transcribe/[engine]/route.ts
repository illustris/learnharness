import { batchTranscriptionPost, withUser } from "@/src/server";

export const dynamic = "force-dynamic";

async function POST_handler(request: Request, ctx: { params: Promise<{ engine: string }> }) {
	return batchTranscriptionPost(request, (await ctx.params).engine);
}

export const POST = withUser(POST_handler);
