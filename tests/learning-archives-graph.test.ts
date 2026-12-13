import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { GraphChain, GraphNode } from "../src/core/contracts/graph.ts";
import type { GraphContext } from "../src/server/learning-archives/graph-context.ts";
import type { ArchiveGraph } from "../src/store/learning-archives/graph.ts";

// The selection module loads store config on import. Install isolated paths first.
const root = await mkdtemp(join(tmpdir(), "lh-evidence-"));
process.env.LH_DATA_DIR = root;
process.env.LH_AUTH_FILE = join(root, "auth.json");
delete process.env.LH_OIDC_ISSUER;
test.after(() => rm(root, { recursive: true, force: true }));
await writeFile(process.env.LH_AUTH_FILE, "{}");
const { planNodes, mergeEvidence } = await import("../src/server/learning-archives/evidence.ts");
const { getGraph, deriveView } = await import("../src/core/graph.ts");
const { validateGraph } = await import("../src/store/learning-archives/graph.ts");

const at = "2026-01-01T12:00:00.000Z";
const point = { chatId: "chat_source", messageId: "steer_job_old" };
const mapped = { chatId: "chat_fork", messageId: "steer_job_new" };
const a: GraphNode = { id: "n_a", name: "A", statement: "First claim", createdAt: at, aliases: [], provenance: [point] };
const b: GraphNode = { ...a, id: "n_b", name: "B", statement: "Second claim", provenance: [] };
const c: GraphNode = { ...b, id: "n_c", name: "C", statement: "Conclusion" };
const chain: GraphChain = { id: "arg_one", premises: [b.id, a.id], conclusion: c.id, createdAt: at, provenance: [point] };
const empty: ArchiveGraph = { nodes: [], chains: [], sessions: [], coverage: [] };
const original = { ...empty, nodes: [a, b, c], chains: [chain] };
const here = { x: 1, y: 1 }, there = { x: 2, y: 3 };

function context(incoming: ArchiveGraph, local: ArchiveGraph = empty): GraphContext {
	return {
		incoming, local, mode: "merge", originId: "source", links: [], warnings: [],
		receipt: { mappings: {}, branches: {}, flashcards: {} },
		nodes: new Map(), sources: new Map([[point.chatId, mapped.chatId]]),
		messages: new Map([[point.chatId, new Map([[point.messageId, mapped.messageId]])]]),
		reservedNodes: new Set(), reservedSources: new Set(),
	};
}

function replay(ctx: GraphContext, local: ArchiveGraph): GraphContext {
	const next = context(ctx.incoming, local);
	next.receipt = structuredClone(ctx.receipt);
	planNodes(next);
	return next;
}

test("collisions reserve unbound targets, preserve local rows and positions, and remap the whole argument once", () => {
	const local = { ...original, nodes: [{ ...a, statement: "An independent definition" }, b, c],
		positions: { positions: { n_a: here, n_b: here, arg_one: here }, updatedAt: at } };
	const incoming = { ...original, positions: { positions: { n_a: there, n_b: there, arg_one: there, n_stale: there }, updatedAt: at } };
	const ctx = context(incoming, local);
	ctx.nodes.set("n_missing", c.id);
	planNodes(ctx);
	assert.equal(ctx.nodes.get("n_missing"), c.id);
	assert.equal(ctx.nodes.get(b.id), b.id);
	const target = ctx.nodes.get(a.id)!;
	assert.match(target, /^n_[0-9a-f]{12}$/);
	const result = mergeEvidence(ctx);
	const argument = result.chains[1]!;
	assert.match(argument.id, /^arg_[0-9a-f]{12}$/);
	assert.deepEqual(result.nodes, [...local.nodes, { ...a, id: target, provenance: [mapped] }]);
	assert.deepEqual(result.chains, [chain, { ...chain, id: argument.id, premises: [b.id, target], provenance: [mapped] }]);
	assert.deepEqual(result.positions?.positions, { ...local.positions.positions, [target]: there, [argument.id]: there });
	validateGraph({ ...local, ...result });
	assert.deepEqual(mergeEvidence(replay(ctx, { ...local, ...result })), result);
	assert.equal(incoming.nodes[0]!.provenance[0]!.chatId, point.chatId);
});

test("a narrowed slice records no excluded evidence and does not bind reserved historical references", () => {
	const local = { ...empty, nodes: [b], positions: { updatedAt: at, positions: { n_b: here } } };
	const ctx = context(original, local);
	ctx.nodes.set("n_historical", a.id);
	ctx.reservedNodes.add(c.id);
	planNodes(ctx);
	assert.notEqual(ctx.nodes.get(a.id), a.id);
	assert.notEqual(ctx.nodes.get(c.id), c.id);
	ctx.incoming = empty;
	assert.deepEqual(mergeEvidence(ctx), { nodes: [b], chains: [], positions: local.positions });
	assert.deepEqual(ctx.receipt.mappings, {});
	ctx.incoming = { ...empty, nodes: [c] };
	assert.deepEqual(mergeEvidence(ctx).nodes, [b, { ...c, id: ctx.nodes.get(c.id) }]);
	assert.deepEqual(Object.values(ctx.receipt.mappings).map(m => m.id), [ctx.nodes.get(c.id)]);
});

test("a statement match is advisory; a confirmed link adds ordered, distinct evidence and reuses reversed premises", () => {
	const localA = { ...a, id: "n_local", statement: " FIRST  claim\n", name: "Canonical", provenance: [{ chatId: "chat_local", messageId: "" }] };
	const phrasing = { ...a, statement: "Another phrasing", aliases: ["also this"] };
	const localChain = { ...chain, id: "arg_local", premises: [localA.id, b.id], provenance: localA.provenance };
	const local = { ...empty, nodes: [localA, b, c], chains: [localChain] };
	const incoming = { ...original, nodes: [a, a, b, phrasing, c, phrasing],
		chains: [chain, { ...chain, premises: [a.id, b.id] }], positions: { updatedAt: at, positions: { arg_one: here, n_a: there } } };
	const unlinked = context(incoming, local);
	const review = planNodes(unlinked);
	assert.deepEqual(review.map(row => row.id), [a.id, b.id, c.id]);
	assert.deepEqual(review[0]!.suggestions, [localA.id]);
	assert.equal(unlinked.nodes.get(a.id), a.id);

	const ctx = context(incoming, local);
	ctx.links.push({ id: a.id, linkTo: localA.id });
	planNodes(ctx);
	const result = mergeEvidence(ctx);
	assert.deepEqual(result.nodes, [...local.nodes, { ...a, id: localA.id, provenance: [mapped] }, { ...phrasing, id: localA.id, provenance: [mapped] }]);
	assert.deepEqual(result.chains, [localChain, { ...chain, id: localChain.id, premises: [b.id, localA.id], provenance: [mapped] }]);
	assert.deepEqual(result.positions?.positions, { arg_local: here, n_local: there });
	const graph = getGraph({ readNodes: () => result.nodes, readChains: () => result.chains });
	assert.deepEqual(graph.nodes[0], { ...localA, aliases: [a.statement, phrasing.statement, ...phrasing.aliases], provenance: [...localA.provenance, mapped] });
	assert.deepEqual(deriveView(graph).impLinks, [{ id: localChain.id, premises: localChain.premises, conclusion: c.id }]);
	const again = replay(ctx, { ...local, ...result });
	assert.equal(again.nodes.get(a.id), localA.id);
	assert.deepEqual(mergeEvidence(again), result);
	const replaced = replay(ctx, { ...local, nodes: [{ ...localA, createdAt: "2026-02-01T00:00:00Z" }, b, c] });
	assert.notEqual(replaced.nodes.get(a.id), localA.id);
	assert.equal(mergeEvidence(replaced).nodes.at(-1)!.id, replaced.nodes.get(a.id));
});

test("invalid explicit links cannot invent a destination, collapse premises or imply themselves", () => {
	for (const linkTo of ["n_missing", b.id, c.id]) {
		const ctx = context(original, { ...empty, nodes: [b, c] });
		ctx.links.push({ id: a.id, linkTo });
		assert.throws(() => {
			planNodes(ctx);
			mergeEvidence(ctx);
		}, { code: "invalid_choices" });
	}
});

test("restore receipts protect deleted nodes and arguments; only explicit relinking supplies a new endpoint", () => {
	const ctx = context(original);
	ctx.mode = "restore";
	planNodes(ctx);
	const withoutChain = replay(ctx, { ...original, chains: [] });
	assert.deepEqual(mergeEvidence(withoutChain).chains, []);
	assert.match(withoutChain.warnings.join(" "), /deleted/);
	const replacement = { ...a, id: "n_new" };
	const local = { ...empty, nodes: [replacement, b, c] };
	const absent = replay(ctx, local);
	const skipped = mergeEvidence(absent);
	assert.deepEqual(skipped, { nodes: local.nodes, chains: [] });
	assert.match(absent.warnings.join(" "), /deleted/);
	const chosen = context(original, local);
	chosen.receipt = ctx.receipt;
	chosen.links.push({ id: a.id, linkTo: replacement.id });
	planNodes(chosen);
	const linked = mergeEvidence(chosen);
	assert.deepEqual(linked.chains[0]!.premises, [b.id, replacement.id]);
	assert.deepEqual(mergeEvidence(replay(chosen, { ...local, ...linked })), linked);
});
