import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ArchiveGraph } from "../src/store/learning-archives/graph.ts";

// Config snapshots the data and auth paths on first import. Load app
// modules only after installing the isolated paths, including transitive imports.
const root = await mkdtemp(join(tmpdir(), "lh-archive-graph-"));
const dir = join(root, "stage");
process.env.LH_DATA_DIR = root;
process.env.LH_AUTH_FILE = join(root, "auth.json");
test.after(() => rm(root, { recursive: true, force: true }));
await mkdir(dir);
await writeFile(process.env.LH_AUTH_FILE, "{}");

const { readGraph, stageGraph, validateGraph } = await import("../src/store/learning-archives/graph.ts");
const { ArchiveError, stage, text } = await import("../src/store/learning-archives/records.ts");
const { DEFAULT_RENDER_SETTINGS } = await import("../src/core/render-settings.ts");
const { getGraph, deriveView } = await import("../src/core/graph.ts");
const invalid = (err: unknown) => err instanceof ArchiveError && err.status === 422 && err.code === "invalid_archive";
const at = "2026-01-01T12:00:00.000Z";
const deleted = { chatId: "chat_deleted", messageId: "m_1" };
const notes = { chatId: "src_notes", messageId: "" };
const first = { id: "n_a", name: "A", statement: "First statement", createdAt: at, aliases: [], provenance: [] };
const link = { ...first, name: "Other label", statement: "Another phrasing", aliases: ["also A"], provenance: [deleted] };
const chain = { id: "arg_c", premises: ["n_b", "n_a"], conclusion: "n_c", provenance: [notes], createdAt: at };
const checkpoint = { chatId: notes.chatId, foldedAt: at };
const coverage = { chatId: "chat_teach", foldedAt: at, tokens: 5, fp: "a".repeat(64) };
const folder = { id: "folder_empty", name: "Empty", parentId: null, createdAt: at };
const source = { id: notes.chatId, filePath: "unavailable/notes.md", importedAt: at, contentFp: "legacy", extractions: [] };
const graph: ArchiveGraph = {
	nodes: [first, { ...first, id: "n_b", name: "B", provenance: [notes] }, link, { ...first, id: "n_c", name: "C" }],
	chains: [chain, { ...chain, premises: ["n_a", "n_b"], provenance: [deleted] }, chain],
	sessions: [checkpoint, checkpoint],
	coverage: [coverage, { ...coverage, tokens: 8, fp: "b".repeat(64) }],
	sources: { src_notes: source },
	organization: {
		version: 1, folders: [folder, { ...folder, id: "folder_notes", name: "Notes", importPath: "unavailable" }],
		placements: { src_notes: { folderId: "folder_notes", name: "Display override" }, chat_deleted: { folderId: null } },
	},
	positions: { updatedAt: at, positions: { n_a: { x: 1e6, y: -1e6 }, arg_c: { x: -2.5, y: 9 } } },
	render: DEFAULT_RENDER_SETTINGS,
	"graph-format": { version: 1 },
};

test("raw assertions, missing groups, repeated checkpoints and native sidecars survive an archive round trip", async () => {
	const expected = structuredClone(graph);
	const records = await stageGraph(graph, dir);
	assert.deepEqual(records.map(r => [r.kind, r.id]), Object.keys(expected).map(k => [k, ""]));
	assert.equal(await text(records[0]!), expected.nodes.map(n => JSON.stringify(n) + "\n").join(""));
	const restored = await readGraph(records.reverse());
	assert.deepEqual(restored, expected);
	const folded = getGraph({ readNodes: () => restored.nodes, readChains: () => restored.chains });
	assert.deepEqual(folded.nodes[0], { ...first, aliases: [link.statement, "also A"], provenance: [deleted] });
	assert.deepEqual(folded.chains, [{ ...chain, provenance: [notes, deleted] }]);
	assert.deepEqual(deriveView(folded).impLinks, [{ id: "arg_c", premises: ["n_b", "n_a"], conclusion: "n_c" }]);
});

test("unstamped sparse inventories preserve JSONL order, tolerate blank lines and never open unrelated kinds", async () => {
	const data = `\r\n${JSON.stringify(first)}\r\n \t\n${JSON.stringify(link)}`;
	const nodes = await stage(dir, "nodes", "", data);
	const unrelated = { ...nodes, kind: "chat" as const, id: "chat_x", file: join(dir, "missing") };
	assert.deepEqual(await readGraph([unrelated, nodes]), { nodes: [first, link], chains: [], sessions: [], coverage: [] });
	const empty = await stageGraph(await readGraph([unrelated]), dir);
	assert.deepEqual(empty.map(r => [r.kind, r.bytes]), [["nodes", 0], ["chains", 0], ["sessions", 0], ["coverage", 0]]);
	await assert.rejects(readGraph([nodes, nodes]), invalid);
	await assert.rejects(readGraph([{ ...nodes, id: "unexpected" }]), invalid);
});

test("one bad line rejects the ledger, even surrounded by valid assertions", async () => {
	const good = JSON.stringify(first);
	for (const bad of ["{", "null", "[]", "{}", good.replace("{", '{"\\u0069d":"n_a",'),
		JSON.stringify({ ...first, aliases: [1] }), JSON.stringify({ ...first, provenance: [{ chatId: "chat_x" }] }),
		JSON.stringify({ ...first, edges: [] }), JSON.stringify({ ...first, id: "../n_x" })]) {
		const record = await stage(dir, "nodes", "", `${good}\n${bad}\n${good}\n`);
		await assert.rejects(readGraph([record]), invalid);
	}
	await assert.rejects(readGraph([await stage(dir, "nodes", "", Buffer.from([0xff]))]), invalid);
});

test("broken chain identities, endpoints, checkpoints and coverage cannot be staged", async () => {
	const isolated = await mkdtemp(join(root, "invalid-"));
	for (const change of [
		{ chains: [{ ...chain, premises: [] }] },
		{ chains: [{ ...chain, premises: ["n_a", "n_a"] }] },
		{ chains: [{ ...chain, premises: ["n_unknown"] }] },
		{ chains: [{ ...chain, conclusion: "n_unknown" }] },
		{ chains: [{ ...chain, conclusion: "n_a" }] },
		{ chains: [chain, { ...chain, premises: ["n_b"] }] },
		{ sessions: [{ ...checkpoint, chatId: "../chat_x" }] },
		{ coverage: [{ ...coverage, tokens: -1 }] },
		{ coverage: [{ ...coverage, tokens: 1.25 }] },
		{ coverage: [{ ...coverage, fp: "not-a-fingerprint" }] },
	]) {
		await assert.rejects(stageGraph({ ...graph, ...change }, isolated), invalid);
	}
	assert.deepEqual(await readdir(isolated), []);
});

test("invalid stamps, nested usage, folders, layout and render data fail instead of being repaired", async () => {
	const corrupt: [keyof ArchiveGraph, unknown][] = [
		["graph-format", null], ["graph-format", {}], ["graph-format", { version: 0 }],
		["graph-format", { version: "1" }], ["graph-format", { version: 2 }],
		["sources", { src_other: source }], ["sources", { src_notes: { ...source, extractions: [{}] } }],
		["organization", { version: 1, folders: [{ ...folder, parentId: "missing" }], placements: {} }],
		["organization", { version: 1, folders: [{ ...folder, parentId: "f" }, { ...folder, id: "f", parentId: folder.id }], placements: {} }],
		["organization", { version: 1, folders: [], placements: { src_notes: { folderId: "missing" } } }],
		["positions", { positions: {} }], ["positions", { positions: [], updatedAt: at }],
		["positions", { positions: { n_a: { x: -1000001, y: 1 } }, updatedAt: at }],
		["render", { ...DEFAULT_RENDER_SETTINGS, physics: { ...DEFAULT_RENDER_SETTINGS.physics, gravity: -1 } }],
	];
	for (const [kind, value] of corrupt) {
		const record = await stage(dir, kind, "", JSON.stringify(value));
		await assert.rejects(readGraph([record]), invalid);
	}
	assert.throws(() => validateGraph({ ...graph, positions: { positions: { n_a: { x: NaN, y: 0 } }, updatedAt: at } }), invalid);
});

test("only the live adapter skips malformed JSONL rows; archive reads leave the source untouched", async () => {
	const { graphStore } = await import("../src/store/graph.ts");
	const { ledgerFiles } = await import("../config.ts");
	const data = `${JSON.stringify(first)}\n{bad\n${JSON.stringify(link)}\n`;
	await mkdir(join(root, "graph"), { recursive: true });
	await writeFile(ledgerFiles().nodes, data);
	assert.deepEqual(graphStore.readNodes(), [first, link]);
	await assert.rejects(readGraph([await stage(dir, "nodes", "", data)]), invalid);
	assert.equal(await readFile(ledgerFiles().nodes, "utf8"), data);
});
