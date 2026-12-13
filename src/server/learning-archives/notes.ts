import { randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { NotesSource } from "../../core/contracts/graph.ts";
import { archiveCanonical } from "../../core/learning-archives.ts";
import {
	emptySourceOrganization, parseSourceOrganization, type SourceFolder, type SourceOrganization,
} from "../../core/source-organization.ts";
import type { ArchiveGraph } from "../../store/learning-archives/graph.ts";
import { digest } from "../../store/learning-archives/records.ts";
import type { GraphContext } from "./graph-context.ts";
import { mappingKey } from "./receipts.ts";
import { graphSources } from "./reservations.ts";

// A path can be re-imported with entirely different contents. Only the log
// can grow independently of a given import's metadata.
function identity(source: NotesSource) {
	return digest(JSON.stringify([source.filePath, source.importedAt, source.contentFp]));
}

function usageConflict(local: NotesSource, incoming: NotesSource) {
	const runs = new Map(local.extractions?.map(run => [run.startedAt, run]));
	return incoming.extractions?.find(run => runs.has(run.startedAt) && !isDeepStrictEqual(runs.get(run.startedAt), run));
}

function copyAllocator(ctx: GraphContext, paths: Set<string>, incomingIds: Set<string>) {
	const next = new Map<string, number>();
	return (filePath: string) => {
		const base = filePath.split(/[\\/]/).pop();
		const name = !base || base === "." || base === ".." ? "notes" : base;
		const dot = name.lastIndexOf(".");
		const stem = dot > 0 ? name.slice(0, dot) : name, ext = name.slice(stem.length);
		for (let n = next.get(name) ?? 1; ; n++) {
			const path = `Imported/${ctx.originId}/${stem}${n === 1 ? "" : `-${n}`}${ext}`;
			if (paths.has(path)) continue;
			const id = `src_${digest(path).slice(0, 12)}`;
			if (ctx.reservedSources.has(id) || incomingIds.has(id)) continue;
			next.set(name, n + 1);
			return { id, path };
		}
	};
}

const folderKey = (folder: SourceFolder) => mappingKey("folder", folder.id, folder.createdAt);

/** Resolve source identities before session comparison. Only incoming graph
 * references can introduce missing groups; reservations are destination IDs. */
export function planSources(ctx: GraphContext): void {
	const { local, incoming, reservedSources, receipt, sources } = ctx;
	const restore = ctx.mode === "restore";
	const ids = graphSources(incoming);
	const claimed = new Set(sources.values());
	for (const id of claimed) reservedSources.add(id);
	for (const id of graphSources(local)) reservedSources.add(id);
	const paths = new Set(Object.values(local.sources ?? {}).map(source => source.filePath));
	// A generated path must not displace a later incoming file, including
	// legacy sources whose IDs were not derived from their paths.
	const occupiedPaths = new Set(paths);
	for (const source of Object.values(incoming.sources ?? {})) occupiedPaths.add(source.filePath);
	const allocate = copyAllocator(ctx, occupiedPaths, ids);
	const notePaths = ctx.notePaths ??= new Map();
	for (const source of Object.values(incoming.sources ?? {})) {
		const { id, filePath } = source;
		if (sources.has(id)) continue;
		let key = mappingKey("note", id, identity(source));
		let prior = restore ? undefined : receipt.mappings[key];
		let target = prior && local.sources?.[prior.id];
		// Route by the conflicting event, not the whole growing log. A later
		// extraction on either branch must not create another copy.
		while (prior && target && identity(target) === prior.definition) {
			const conflict = usageConflict(target, source);
			if (!conflict) break;
			key = mappingKey("note-conflict", key, digest(archiveCanonical(conflict)));
			prior = receipt.mappings[key];
			target = prior && local.sources?.[prior.id];
		}
		let dest = id, path = filePath;
		if (prior && !target) {
			(ctx.deletedSources ??= new Set()).add(id);
			ctx.warnings.push(`Previously imported notes ${id} were deleted. Skipping their evidence.`);
			sources.set(id, prior.id);
			reservedSources.add(prior.id);
			continue;
		}
		if (prior && target && !claimed.has(target.id) && identity(target) === prior.definition) {
			dest = target.id;
			path = target.filePath;
		} else if (!restore && (claimed.has(id) || (!isDeepStrictEqual(local.sources?.[id], source)
			&& (reservedSources.has(id) || paths.has(filePath))))) {
			({ id: dest, path } = allocate(filePath));
			ctx.warnings.push(`Conflicting notes ${id} will be preserved as an imported copy (${dest}).`);
		}
		sources.set(id, dest);
		notePaths.set(id, path);
		claimed.add(dest);
		reservedSources.add(dest);
		paths.add(path);
		occupiedPaths.add(path);
		if (!prior || prior.id !== dest || !target || prior.definition !== identity(target)) {
			receipt.mappings[key] = { id: dest, definition: identity({ ...source, filePath: path }) };
		}
	}
	for (const id of ids) {
		if (sources.has(id)) continue;
		const key = mappingKey("unbound:source", id);
		const prior = restore ? undefined : receipt.mappings[key]?.id;
		let dest = prior ?? id;
		if (!restore && (claimed.has(dest) || local.sources?.[dest] || (!prior && reservedSources.has(dest)))) {
			do dest = id.startsWith("src_") ? `src_${randomBytes(6).toString("hex")}` : `chat_${randomUUID()}`;
			while (reservedSources.has(dest) || ids.has(dest));
		}
		sources.set(id, dest);
		claimed.add(dest);
		reservedSources.add(dest);
		if (dest !== prior) receipt.mappings[key] = { id: dest };
		ctx.warnings.push(`Historical source ${id} has no record. Preserving its evidence under ${dest}.`);
	}
	// The restore planner writes the original graph without calling mergeNotes.
	if (restore) for (const folder of incoming.organization?.folders ?? []) {
		receipt.mappings[folderKey(folder)] = { id: folder.id };
	}
}

function mergeOrganization(ctx: GraphContext): SourceOrganization | undefined {
	const local = ctx.local.organization && parseSourceOrganization(ctx.local.organization);
	const incoming = ctx.incoming.organization && parseSourceOrganization(ctx.incoming.organization);
	if (!incoming) return local;
	const out = local ? { ...local, folders: [...local.folders], placements: { ...local.placements } } : emptySourceOrganization();
	const existing = new Map(out.folders.map(folder => [folder.id, folder]));
	const paths = new Set(out.folders.map(folder => folder.importPath));
	const ids = new Map<string, string>();
	const used = new Set(existing.keys());
	const added: SourceFolder[] = [];
	// Parents may follow children, so allocate before remapping any edges.
	for (const folder of incoming.folders) {
		const key = folderKey(folder);
		const prior = ctx.receipt.mappings[key]?.id;
		if (prior && !existing.has(prior)) {
			ctx.warnings.push(`Previously imported folder ${folder.id} was deleted. Leaving it absent.`);
			continue;
		}
		let id = prior ?? folder.id;
		if (existing.get(id)?.createdAt !== folder.createdAt) {
			while (used.has(id)) id = `folder_${randomUUID()}`;
			used.add(id);
			added.push(folder);
		} else if (folder.importPath !== undefined && existing.get(id)?.importPath !== folder.importPath) {
			ctx.warnings.push(`Kept the local folder association instead of importPath for ${folder.id}.`);
		}
		ids.set(folder.id, id);
		if (prior !== id) ctx.receipt.mappings[key] = { id };
	}
	for (const folder of added) {
		const copy = { ...folder, id: ids.get(folder.id)!, parentId: folder.parentId === null ? null : ids.get(folder.parentId) ?? null };
		if (copy.importPath !== undefined && paths.has(copy.importPath)) {
			delete copy.importPath;
			ctx.warnings.push(`Omitted conflicting importPath for folder ${folder.id}.`);
		}
		paths.add(copy.importPath);
		out.folders.push(copy);
	}
	for (const [raw, placement] of Object.entries(incoming.placements)) {
		if (ctx.deletedSources?.has(raw)) continue;
		const id = ctx.sources.get(raw)!;
		out.placements[id] ??= { ...placement, folderId: placement.folderId === null ? null : ids.get(placement.folderId) ?? null };
	}
	return parseSourceOrganization(out);
}

function mergeCheckpoints(ctx: GraphContext) {
	const sessions = [...ctx.local.sessions];
	const counts = new Map<string, number>();
	const key = (id: string, at: string) => `${id}:${at}`;
	for (const row of sessions) {
		const k = key(row.chatId, row.foldedAt);
		counts.set(k, (counts.get(k) ?? 0) + 1);
	}
	// Consume one local occurrence at a time. Extra repeats in the archive
	// are distinct evidence, in encounter order, even at identical timestamps.
	for (const row of ctx.incoming.sessions) {
		if (ctx.deletedSources?.has(row.chatId)) continue;
		const chatId = ctx.sources.get(row.chatId)!;
		const k = key(chatId, row.foldedAt), remaining = counts.get(k) ?? 0;
		if (remaining) counts.set(k, remaining - 1);
		else sessions.push({ ...row, chatId });
	}
	return sessions;
}

export function mergeNotes(ctx: GraphContext): Pick<ArchiveGraph, "sources" | "organization" | "sessions"> {
	const { incoming, local } = ctx;
	if (ctx.mode === "restore") {
		return { sources: incoming.sources ?? local.sources, organization: incoming.organization ?? local.organization, sessions: incoming.sessions };
	}
	const sources = incoming.sources ? { ...local.sources } : local.sources;
	for (const source of Object.values(incoming.sources ?? {})) {
		if (ctx.deletedSources?.has(source.id)) continue;
		const id = ctx.sources.get(source.id)!;
		const existing = local.sources?.[id];
		if (!existing) {
			sources![id] = { ...source, id, filePath: ctx.notePaths!.get(source.id)! };
		} else if (source.extractions?.length) {
			const seen = new Set(existing.extractions?.map(run => run.startedAt));
			const extra = source.extractions.filter(run => !seen.has(run.startedAt));
			if (extra.length) sources![id] = { ...existing, extractions: [...existing.extractions ?? [], ...extra] };
		}
	}
	return { sources, organization: mergeOrganization(ctx), sessions: mergeCheckpoints(ctx) };
}
