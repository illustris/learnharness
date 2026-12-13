import { withUser } from "@/src/server";

export const dynamic = "force-dynamic";

// Gated like the session probe. No lesson URL, draft, or opener is needed.
export const GET = withUser(() => new Response(
	"Signed in. Close this tab and return to your original LearnHarness tab to check your saved work.",
	{ headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" } },
), { sessionAuth: true });
