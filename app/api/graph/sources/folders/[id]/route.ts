import { deleteFolderWithSessions, readOrganizationAction, SourceDeletionError, SourceOrganizationInputError, withUser } from "@/src/server";
import type { ChatDeleteMode } from "@/src/core";
import { emit } from "@/src/server";

export const dynamic = "force-dynamic";

/**
 * DELETE /api/graph/sources/folders/[id]?mode=preserve-graph|delete-nodes —
 * the sidebar's folder Delete: the folder, its subfolders and every session
 * inside; imported notes inside move to the folder's parent. The mode is
 * required, as is the scope the user reviewed (JSON body). A stale scope
 * returns 409 and requires a fresh confirmation; no records are deleted.
 */
async function DELETE_handler(request: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const mode = new URL(request.url).searchParams.get("mode") as ChatDeleteMode;
	try { return Response.json({ ok: true, ...(await deleteFolderWithSessions(id, mode, await readOrganizationAction(request))) }); }
	catch (error) {
		if (error instanceof SourceDeletionError) return Response.json({ error: error.message, code: error.code }, { status: error.status });
		if (error instanceof SourceOrganizationInputError) return Response.json({ error: error.message, code: "bad_folder_scope" }, { status: 400 });
		return Response.json({ error: "Could not finish deleting the folder. Some sessions may already have been removed; refresh or retry.", code: "error" }, { status: 500 });
	} finally {
		emit("sources-changed", {}); emit("chats-changed", {}); emit("activity-changed", {});
	}
}

// Hosted mode: each handler runs inside the request's user scope (withUser
// reads the identity the proxy verified). Inert outside hosted mode.
export const DELETE = withUser(DELETE_handler);
