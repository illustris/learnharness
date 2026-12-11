/** GET /api/stt/local — managed model state, independent of engine selection. */
import { localSttStatusResponse, withUser } from "@/src/server";

export const dynamic = "force-dynamic";

export const GET = withUser(() => localSttStatusResponse());
