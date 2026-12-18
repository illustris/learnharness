import { randomBytes } from "node:crypto";
import { withUser } from "@/src/server";

export const dynamic = "force-dynamic";

// Only a hint. Every receiving tab independently verifies its account and chat.
export const GET = withUser(() => {
	const nonce = randomBytes(18).toString("base64");
	return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Signed in to LearnHarness</title></head>
<body><p>Signed in. You can return to your lesson.</p>
<script nonce="${nonce}">
try {
  const channel = new BroadcastChannel('lh:signin');
  channel.postMessage('complete');
  channel.close();
} finally { window.close(); }
</script></body></html>`, { headers: {
		"Cache-Control": "no-store", "Content-Type": "text/html; charset=utf-8",
		"Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'`,
		"Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
	} });
}, { sessionAuth: true });
