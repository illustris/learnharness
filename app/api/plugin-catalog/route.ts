import { communityPluginCatalog, withUser } from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const GET = withUser((request: Request) => communityPluginCatalog.list(request));
