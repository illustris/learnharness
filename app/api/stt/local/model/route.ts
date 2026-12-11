/** POST starts the explicit model download; DELETE cancels or removes it. */
import { localSttDownloadResponse, localSttRemoveResponse, withUser } from "@/src/server";

export const dynamic = "force-dynamic";

export const POST = withUser(() => localSttDownloadResponse());
export const DELETE = withUser(() => localSttRemoveResponse());
