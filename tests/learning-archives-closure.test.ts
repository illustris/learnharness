import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { GraphNode, ProvenancePoint } from "../src/core/contracts/graph.ts";
import type { ArchiveGraph } from "../src/store/learning-archives/graph.ts";

const root = await mkdtemp(join(tmpdir(), "lh-archive-closure-"));
test.after(() => rm(root, { recursive: true, force: true }));
process.env.LH_DATA_DIR = root;
process.env.LH_AUTH_FILE = join(root, "auth.json");
await writeFile(process.env.LH_AUTH_FILE, "{}");
// Transitive config imports capture paths on load, so isolate them first.
const { sliceGraph, validateClosure } = await import("../src/server/learning-archives/closure.ts");
const { validateGraph } = await import("../src/store/learning-archives/graph.ts");
const { DEFAULT_RENDER_SETTINGS } = await import("../src/core/render-settings.ts");

const at = "2026-01-01T00:00:00.000Z";
const a = { chatId: "chat_a", messageId: "first" };
const b = { chatId: "chat_b", messageId: "second" };
const excluded = { chatId: "chat_private", messageId: "private" };
const notes = { chatId: "src_private", messageId: "" };
const missing = { chatId: "chat_deleted", messageId: "old" };
const selected = new Set([a.chatId, b.chatId]);
const references = new Set(["n_practice", "n_context", "n_gone"]);
function node(id: string, ...provenance: ProvenancePoint[]): GraphNode {
	return { id, name: id.slice(2), statement: `Definition of ${id}`, aliases: [], provenance, createdAt: at };
}
const shared = { ...node("n_shared", excluded), aliases: ["private synonym"] };
const link = { ...node(shared.id, a), statement: "Another phrasing", aliases: ["shared wording"] };
const mixed = { ...node("n_mixed", b, notes, a, b), aliases: ["private alias"] };
const chain = { id: "arg_joint", premises: [shared.id, "n_end"], conclusion: "n_result", provenance: [excluded, a], createdAt: at };
const repeated = { ...chain, id: "arg_again", premises: ["n_end", shared.id], provenance: [b] };
const direct = { ...chain, id: "arg_direct", premises: [shared.id], provenance: [a] };
const unrelated = { ...chain, id: "arg_private", premises: ["n_private"], provenance: [notes] };
const checkpoint = { chatId: a.chatId, foldedAt: at };
const coverage = { chatId: b.chatId, foldedAt: at, tokens: 3, fp: "b".repeat(64) };
const parent = { id: "folder_parent", name: "Parent", parentId: null, createdAt: at };
const child = { ...parent, id: "folder_child", name: "Child", parentId: parent.id };
const sibling = { ...child, id: "folder_private", name: "private empty folder" };
const pos = { x: 1, y: -2 };
const raw: ArchiveGraph = {
	nodes: [shared, node("n_private", notes), mixed, node("n_end", excluded), link, node("n_result", notes),
		{ ...link, statement: "private link", provenance: [excluded] }, link, node("n_practice", missing),
		{ ...node("n_context"), aliases: ["private legacy alias"] }],
	chains: [chain, unrelated, repeated, direct],
	sessions: [checkpoint, { ...checkpoint, chatId: notes.chatId }, checkpoint],
	coverage: [coverage, { ...coverage, chatId: excluded.chatId }, coverage],
	organization: {
		version: 1, folders: [child, sibling, { ...parent, importPath: "private/path" }],
		placements: { chat_a: { folderId: child.id }, chat_b: { folderId: null }, src_private: { folderId: parent.id, name: "private title" } },
	},
	positions: { updatedAt: at, positions: { n_shared: pos, n_context: pos, n_private: pos, n_gone: pos,
		arg_joint: pos, arg_again: pos, arg_direct: pos, arg_private: pos } },
	sources: { src_private: { id: notes.chatId, filePath: "private/file.md", importedAt: at } },
	render: DEFAULT_RENDER_SETTINGS, "graph-format": { version: 1 },
};

const subset: ArchiveGraph = {
	nodes: [node(shared.id), node(mixed.id, b, a, b), node("n_end"), link, node("n_result"), link, node("n_practice"), node("n_context")],
	chains: [{ ...chain, provenance: [a] }, repeated, direct], sessions: [checkpoint, checkpoint], coverage: [coverage, coverage],
	organization: { version: 1, folders: [child, parent], placements: { chat_a: { folderId: child.id }, chat_b: { folderId: null } } },
	positions: { updatedAt: at, positions: { n_shared: pos, n_context: pos, arg_joint: pos } }, "graph-format": { version: 1 },
};

test("session closure retains ordered evidence and only minimal shared, endpoint and practice definitions", () => {
	validateGraph(raw);
	const before = structuredClone(raw);
	const warnings: string[] = [];
	const { graph, dependencies } = sliceGraph(raw, selected, references, warnings);
	assert.deepEqual(graph, subset);
	assert.doesNotMatch(JSON.stringify({ graph, dependencies, warnings }), /private/);
	assert.deepEqual(dependencies, [shared.id, "n_end", "n_result", "n_practice", "n_context"].map(id => {
		const { name, statement } = node(id);
		return { id, name, statement };
	}));
	assert.match(warnings.join(" "), /n_gone.*unbound/);
	assert.deepEqual(references, new Set(["n_practice", "n_context", "n_gone"]));
	assert.deepEqual(raw, before);
	validateGraph(graph);
	validateClosure(graph, selected, references);
});

test("a workspace merge preserves empty assertions, note records, missing groups and empty folders but not skipped chat evidence", () => {
	const legacy = { ...node("n_old"), aliases: ["legacy"] };
	const emptyChain = { ...chain, id: "arg_old", premises: [legacy.id], provenance: [] };
	const graph: ArchiveGraph = {
		...raw, nodes: [...raw.nodes, legacy, legacy], chains: [...raw.chains, emptyChain, emptyChain],
	};
	const chosen = new Set([...selected, notes.chatId, missing.chatId]);
	const result = sliceGraph(graph, chosen, new Set(), [], true).graph;
	assert.deepEqual(result, {
		...graph, nodes: [node(shared.id), node("n_private", notes), mixed, node("n_end"), link, node("n_result", notes),
			link, node("n_practice", missing), { ...node("n_context"), aliases: ["private legacy alias"] }, legacy, legacy],
		chains: [{ ...chain, provenance: [a] }, unrelated, repeated, direct, emptyChain, emptyChain],
		coverage: [coverage, coverage],
		positions: { updatedAt: at, positions: { n_shared: pos, n_context: pos, n_private: pos, arg_joint: pos } },
	});
	validateGraph(result);
});

test("session uploads cannot smuggle unrelated rows, alias history, labels, paths, global settings or stale coordinates", () => {
	const org = subset.organization!;
	const extra: Partial<ArchiveGraph>[] = [
		{ sources: {} }, { sources: raw.sources }, { render: raw.render },
		{ nodes: [shared, ...subset.nodes.slice(1)] },
		{ nodes: [node("n_extra"), ...subset.nodes] },
		{ nodes: [{ ...node(shared.id), aliases: ["private"] }, ...subset.nodes.slice(1)] },
		{ nodes: [...subset.nodes, node(shared.id)] },
		{ nodes: [...subset.nodes, mixed] },
		{ nodes: subset.nodes.filter(n => n.id !== "n_end") },
		{ chains: [...subset.chains, chain] }, { chains: [...subset.chains, { ...direct, provenance: [] }] },
		{ sessions: raw.sessions }, { coverage: raw.coverage },
		{ organization: { ...org, folders: [...org.folders, sibling] } },
		{ organization: { ...org, folders: [child, { ...parent, importPath: "" }] } },
		{ organization: { ...org, placements: raw.organization!.placements } },
		{ organization: { ...org, placements: { chat_a: { folderId: child.id, name: "private" } } } },
		...['n_gone', 'arg_direct', 'arg_again'].map(id => ({ positions: { updatedAt: at, positions: { [id]: pos } } })),
	];
	for (const change of extra) {
		assert.throws(() => validateClosure({ ...subset, ...change }, selected, references), { status: 422, code: "invalid_archive" });
	}
	assert.throws(() => validateClosure(subset, selected, new Set()), { status: 422, code: "invalid_archive" });
});

test("a selected link alone retains the first identity; a dropped chain cannot claim a surviving chain's position", () => {
	const first = { ...chain, premises: ["n_end", "n_extra"], provenance: [excluded] };
	const next = { ...repeated, premises: ["n_extra", "n_end"] };
	const raw: ArchiveGraph = {
		nodes: [shared, node("n_end", b), node("n_result", b), node("n_extra", b), link],
		chains: [first, next], sessions: [], coverage: [],
		positions: { updatedAt: at, positions: { arg_joint: { x: 10, y: 20 }, arg_again: pos } },
	};
	const { graph, dependencies } = sliceGraph(raw, selected, new Set(), []);
	assert.deepEqual(graph, {
		...raw, nodes: [node(shared.id), ...raw.nodes.slice(1)], chains: [next],
		positions: { updatedAt: at, positions: { arg_again: pos } },
	});
	assert.deepEqual(dependencies, [{ id: shared.id, name: shared.name, statement: shared.statement }]);
	validateClosure(graph, selected, new Set());
});

test("aliases on mixed-source rows cannot be attributed even when both chats are selected", () => {
	const raw: ArchiveGraph = {
		nodes: [{ ...node("n_mixed", a, b), aliases: ["unattributed"] },
			{ ...node("n_single", a, { ...a, messageId: "later" }), aliases: ["attributed"] }],
		chains: [], sessions: [], coverage: [],
	};
	assert.deepEqual(sliceGraph(raw, selected, new Set(), []).graph.nodes, [node("n_mixed", a, b), raw.nodes[1]]);
	assert.throws(() => validateClosure(raw, selected, new Set()), { status: 422, code: "invalid_archive" });
});
