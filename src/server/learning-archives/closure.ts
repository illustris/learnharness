import { isDeepStrictEqual } from "node:util";
import type { ProvenancePoint } from "../../core/contracts/graph.ts";
import { chainKey } from "../../core/graph.ts";
import type { ArchiveNode } from "../../core/learning-archives.ts";
import type { SourceOrganization } from "../../core/source-organization.ts";
import type { ArchiveGraph } from "../../store/learning-archives/graph.ts";
import { valid } from "../../store/learning-archives/records.ts";

function sliceOrganization(org: SourceOrganization, selected: Set<string>, full: boolean): SourceOrganization {
	const placements: SourceOrganization["placements"] = {};
	const parents = full ? undefined : new Map(org.folders.map(folder => [folder.id, folder.parentId]));
	const needed = new Set<string>();
	for (const [id, placement] of Object.entries(org.placements)) {
		if (!selected.has(id)) continue;
		// Display overrides belong to imported files, not to chats.
		placements[id] = full ? placement : { folderId: placement.folderId };
		if (!parents) continue;
		for (let next = placement.folderId; next !== null && !needed.has(next); next = parents.get(next)!) {
			needed.add(next);
		}
	}
	const folders = full ? org.folders : org.folders.filter(folder => needed.has(folder.id))
		.map(({ id, name, parentId, createdAt }) => ({ id, name, parentId, createdAt }));
	return { version: 1, folders, placements };
}

/** Slice validated raw ledgers. A required node supplies a definition, never
 * permission to follow its other assertions or neighbouring arguments. */
export function sliceGraph(
	graph: ArchiveGraph, selected: Set<string>, references: Set<string>, warnings: string[], full = false,
): { graph: ArchiveGraph; dependencies: ArchiveNode[] } {
	const keep = ({ chatId }: { chatId: string }) => selected.has(chatId);
	function trim(points: ProvenancePoint[]) {
		if (!points.length) return full ? points : undefined;
		if (points.every(keep)) return points;
		const retained = points.filter(keep);
		return retained.length ? retained : undefined;
	}
	const required = new Set<string>();
	const chains: ArchiveGraph["chains"] = [];
	for (const row of graph.chains) {
		const provenance = trim(row.provenance);
		if (!provenance) continue;
		chains.push(provenance === row.provenance ? row : { ...row, provenance });
		for (const id of row.premises) required.add(id);
		required.add(row.conclusion);
	}

	// A selected link may occur long after its defining line. Determine
	// membership first, then emit in ledger order without folding aliases.
	for (const row of graph.nodes) {
		if ((full && !row.provenance.length) || row.provenance.some(keep)) required.add(row.id);
	}
	const nodes: ArchiveGraph["nodes"] = [];
	const live = new Set<string>();
	const dependencies: ArchiveNode[] = [];
	for (const row of graph.nodes) {
		const { id, name, statement } = row;
		if (!required.has(id) && !references.has(id)) continue;
		const provenance = trim(row.provenance);
		if (!provenance) {
			if (live.has(id)) continue;
			dependencies.push({ id, name, statement });
			nodes.push({ ...row, aliases: [], provenance: [] });
		} else if (provenance !== row.provenance || (!full && row.aliases.length &&
			provenance.some(point => point.chatId !== provenance[0]!.chatId))) {
			// Mixed assertions have no point-level ownership for their aliases.
			nodes.push({ ...row, aliases: [], provenance });
		} else {
			nodes.push(row);
		}
		live.add(id);
	}
	for (const id of required) valid(live.has(id), "Missing graph chain endpoint.");
	for (const id of references) {
		if (!live.has(id)) warnings.push(`Historical graph target ${id} is missing and will remain unbound.`);
	}

	const result: ArchiveGraph = { nodes, chains, sessions: graph.sessions.filter(keep), coverage: graph.coverage.filter(keep) };
	if (graph["graph-format"]) result["graph-format"] = graph["graph-format"];
	if (full && graph.sources) result.sources = graph.sources;
	if (full && graph.render) result.render = graph.render;
	if (graph.organization) result.organization = sliceOrganization(graph.organization, selected, full);
	if (graph.positions) {
		// Only the first surviving assertion of each multi-premise argument
		// produces a positionable implication node in the native view.
		const seen = new Set<string>();
		for (const row of chains) {
			if (row.premises.length === 1) continue;
			const key = chainKey(row.premises, row.conclusion);
			if (!seen.has(key)) live.add(row.id);
			seen.add(key);
		}
		const positions = Object.fromEntries(Object.entries(graph.positions.positions).filter(([id]) => live.has(id)));
		result.positions = { positions, updatedAt: graph.positions.updatedAt };
	}
	return { graph: result, dependencies };
}

/** After readGraph's structural checks, a sessions archive must already be
 * its own minimal projection. Never silently sanitize an overbroad upload. */
export function validateClosure(graph: ArchiveGraph, selected: Set<string>, references: Set<string>): void {
	const projected = sliceGraph(graph, selected, references, []).graph;
	valid(isDeepStrictEqual(graph, projected), "Graph data outside the selected sessions.");
}
