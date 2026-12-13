import { isDeepStrictEqual } from "node:util";
import {
	CURRENT_GRAPH_FORMAT_VERSION, type CoverageEntry, type GraphChain, type GraphNode,
	type NotesSource, type Position, type ProvenancePoint, type SessionCheckpoint,
} from "../../core/contracts/graph.ts";
import { sanitizeRenderSettings, type GraphRenderSettings } from "../../core/render-settings.ts";
import { parseSourceOrganization, type SourceOrganization } from "../../core/source-organization.ts";
import { isCheckpoint, isCoverageEntry, isGraphChain, isGraphNode, isNotesSource, isPosition } from "../graph-guards.ts";
import { validateExtractions } from "./chat.ts";
import { exact, json, object, strictJson } from "./json.ts";
import { ArchiveError, fileId, stage, text, valid, type StagedRecord } from "./records.ts";

/** Raw JSONL rows in append order, not a folded graph. Missing ledgers read
 * as []; absent JSON sidecars stay absent (no format stamp means v1).
 * Sources are keyed by ID and positions retain the native timestamp wrapper. */
export interface ArchiveGraph {
	nodes: GraphNode[];
	chains: GraphChain[];
	sessions: SessionCheckpoint[];
	coverage: CoverageEntry[];
	sources?: Record<string, NotesSource>;
	organization?: SourceOrganization;
	positions?: { positions: Record<string, Position>; updatedAt: string };
	render?: GraphRenderSettings;
	"graph-format"?: { version: number };
}

const ledgers = ["nodes", "chains", "sessions", "coverage"] as const;
const sidecars = ["sources", "organization", "positions", "render", "graph-format"] as const;
const graphKinds = [...ledgers, ...sidecars];
const timestamp = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value));
const identifier = (id: string) => fileId.test(id) && !Object.hasOwn(Object.prototype, id) && id !== "prototype";
const sourceId = (id: string) => identifier(id) && !id.startsWith("job_");
const nodeId = (id: string) => identifier(id) && id.startsWith("n_") && id.length > 2;
const chainId = (id: string) => identifier(id) && id.startsWith("arg_") && id.length > 4;

function validateProvenance(points: ProvenancePoint[]) {
	// A retained definition may have no points; a historical group may no
	// longer have a chat or source record. Neither case warrants a new ID.
	for (const point of points) {
		exact(point, ["chatId", "messageId"]);
		valid(sourceId(point.chatId) && (!point.chatId.startsWith("src_") || point.messageId === ""));
	}
}

function validateOrganization(state: SourceOrganization) {
	try {
		parseSourceOrganization(state);
	} catch {
		throw new ArchiveError(422, "invalid_archive", "Invalid graph source organization.");
	}
	exact(state, ["version", "folders", "placements"]);
	for (const folder of state.folders) {
		exact(folder, ["id", "name", "parentId", "createdAt", "importPath"]);
		valid(identifier(folder.id) && timestamp(folder.createdAt));
	}
	for (const [id, placement] of Object.entries(state.placements)) {
		valid(sourceId(id));
		exact(placement, ["folderId", "name"]);
	}
}

/** Validate a complete raw graph without folding, mutating, reading the live
 * workspace, or interpreting filePath/importPath as filesystem locations. */
export function validateGraph(graph: ArchiveGraph): void {
	exact(graph, graphKinds);
	for (const kind of ledgers) valid(Array.isArray(graph[kind]));
	const stamp = graph["graph-format"];
	if (stamp !== undefined) {
		exact(stamp, ["version"]);
		valid(stamp.version === CURRENT_GRAPH_FORMAT_VERSION, "Unsupported graph format.");
	}
	const nodes = new Set<string>();
	for (const node of graph.nodes) {
		exact(node, ["id", "name", "statement", "aliases", "createdAt", "provenance"]);
		valid(isGraphNode(node) && nodeId(node.id) && timestamp(node.createdAt), "Invalid graph node.");
		validateProvenance(node.provenance);
		nodes.add(node.id);
	}
	const argumentsById = new Map<string, string>();
	for (const chain of graph.chains) {
		exact(chain, ["id", "premises", "conclusion", "provenance", "createdAt"]);
		valid(isGraphChain(chain) && chainId(chain.id) && timestamp(chain.createdAt), "Invalid graph chain.");
		validateProvenance(chain.provenance);
		valid(nodes.has(chain.conclusion) && chain.premises.every(id => nodes.has(id) && id !== chain.conclusion)
			&& new Set(chain.premises).size === chain.premises.length, "Invalid graph chain endpoints.");
		// The same argument may recur with a different premise order. Never
		// sort the stored array: the first assertion defines the display order.
		const key = `${[...chain.premises].sort().join("+")}>${chain.conclusion}`;
		const previous = argumentsById.get(chain.id);
		valid(previous === undefined || previous === key, "Conflicting graph chain identity.");
		argumentsById.set(chain.id, key);
	}
	for (const row of graph.sessions) {
		exact(row, ["chatId", "foldedAt"]);
		valid(isCheckpoint(row) && sourceId(row.chatId) && timestamp(row.foldedAt), "Invalid graph checkpoint.");
	}
	for (const row of graph.coverage) {
		exact(row, ["chatId", "fp", "tokens", "foldedAt"]);
		valid(isCoverageEntry(row) && sourceId(row.chatId) && !row.chatId.startsWith("src_") && timestamp(row.foldedAt)
			&& /^[a-f0-9]{64}$/.test(row.fp) && Number.isSafeInteger(row.tokens) && row.tokens >= 0, "Invalid graph coverage.");
	}
	if (graph.sources !== undefined) {
		valid(object(graph.sources));
		for (const [id, source] of Object.entries(graph.sources)) {
			exact(source, ["id", "filePath", "importedAt", "contentFp", "extractions"]);
			valid(isNotesSource(source) && source.id === id && identifier(id) && id.startsWith("src_") && id.length > 4
				&& source.filePath.trim() && timestamp(source.importedAt)
				&& (source.contentFp === undefined || typeof source.contentFp === "string"), "Invalid graph source.");
			validateExtractions(source.extractions);
		}
	}
	if (graph.organization !== undefined) validateOrganization(graph.organization);
	if (graph.positions !== undefined) {
		exact(graph.positions, ["positions", "updatedAt"]);
		valid(timestamp(graph.positions.updatedAt) && object(graph.positions.positions));
		for (const [id, position] of Object.entries(graph.positions.positions)) {
			exact(position, ["x", "y"]);
			valid((nodeId(id) || chainId(id)) && isPosition(position) && Math.abs(position.x) <= 1e6 && Math.abs(position.y) <= 1e6,
				"Invalid graph position.");
		}
	}
	if (graph.render !== undefined) {
		valid(isDeepStrictEqual(graph.render, sanitizeRenderSettings(graph.render)), "Invalid graph render settings.");
	}
}

/** Only graph singletons are opened. A torn nonblank line fails the entire
 * read, unlike the live adapter's best-effort ledger reads. */
export async function readGraph(records: StagedRecord[]): Promise<ArchiveGraph> {
	const graph: ArchiveGraph = { nodes: [], chains: [], sessions: [], coverage: [] };
	const seen = new Set<string>();
	for (const record of records) {
		const ledger = ledgers.find(key => key === record.kind);
		if (!ledger && !sidecars.some(key => key === record.kind)) continue;
		valid(record.id === "" && !seen.has(record.kind), "Invalid graph singleton.");
		seen.add(record.kind);
		if (!ledger) {
			Object.assign(graph, { [record.kind]: await json(record) });
			continue;
		}
		const rows: unknown[] = graph[ledger];
		const data = await text(record);
		for (const [line] of data.matchAll(/[^\n]+/g)) {
			if (/^[\t\r ]*$/.test(line)) continue;
			const row = strictJson(line);
			valid(object(row));
			rows.push(row);
		}
	}
	validateGraph(graph);
	return graph;
}

/** Produce singleton staged files (id "") in ledger then sidecar order.
 * Each ledger has one newline per row, including the last, as on append. */
export async function stageGraph(graph: ArchiveGraph, dir: string): Promise<StagedRecord[]> {
	validateGraph(graph);
	const records: StagedRecord[] = [];
	for (const kind of ledgers) {
		const data = graph[kind].map(row => JSON.stringify(row) + "\n").join("");
		records.push(await stage(dir, kind, "", data));
	}
	for (const kind of sidecars) {
		if (graph[kind] !== undefined) records.push(await stage(dir, kind, "", JSON.stringify(graph[kind])));
	}
	return records;
}
