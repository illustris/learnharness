import { pluginTransport, withUser } from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const GET = withUser(() => pluginTransport.list());
export const POST = withUser((request: Request) => pluginTransport.refresh(request));
export const PUT = withUser((request: Request) => pluginTransport.setCommunityEnabled(request));
