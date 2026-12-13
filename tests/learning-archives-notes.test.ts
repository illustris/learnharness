import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { NotesSource } from "../src/core/contracts/graph.ts";
import type { GraphContext } from "../src/server/learning-archives/graph-context.ts";
import type { ArchiveGraph } from "../src/store/learning-archives/graph.ts";

const root = await mkdtemp(join(tmpdir(), "archive-notes-"));
process.env.LH_DATA_DIR = root;
process.env.LH_AUTH_FILE = join(root, "auth.json");
test.after(() => rm(root, { recursive: true, force: true }));
await writeFile(process.env.LH_AUTH_FILE, "{}");
// Reservations transitively load config and stores. Static imports would read the live workspace before isolation.
const { mergeNotes, planSources } = await import("../src/server/learning-archives/notes.ts");
const { validateGraph } = await import("../src/store/learning-archives/graph.ts");

const at = "2026-01-02T00:00:00.000Z";
const later = "2026-01-03T00:00:00.000Z";
const originId = "d9c640e2-3132-490b-be9d-0054d19a6202";
const nativeId = (path: string) => `src_${createHash("sha256").update(path).digest("hex").slice(0, 12)}`;
const filePath = "C:\\source\\topic.md", id = nativeId(filePath);
const stage = { model: "test:model", steps: [] };
const run = { startedAt: 10, at, durationMs: 15, stages: { extractor: stage, auditor: stage } };
const note: NotesSource = { id, filePath, importedAt: at, contentFp: "legacy", extractions: [run] };
const checkpoint = { chatId: id, foldedAt: at };
const folder = { id: "folder_a", name: "A", createdAt: at, parentId: null, importPath: "source" };
const empty: ArchiveGraph = { nodes: [], chains: [], sessions: [], coverage: [] };
const archive: ArchiveGraph = {
	...empty, sources: { [id]: note }, sessions: [checkpoint, checkpoint],
	organization: { version: 1, folders: [folder], placements: { [id]: { folderId: folder.id, name: "My topic" } } },
};

function context(incoming: ArchiveGraph, local: ArchiveGraph = empty, overrides: Partial<GraphContext> = {}): GraphContext {
	return {
		incoming, local, originId, mode: "merge", receipt: { mappings: {}, branches: {}, flashcards: {} },
		warnings: [], nodes: new Map(), messages: new Map(), sources: new Map(), links: [],
		reservedSources: new Set(), reservedNodes: new Set(), ...overrides,
	};
}

test("restore keeps literal paths, IDs, duplicate checkpoints and empty folders; a later merge respects deletions", () => {
	const incoming: ArchiveGraph = {
		...archive, sessions: [checkpoint, { chatId: "chat_missing", foldedAt: at }, checkpoint],
		organization: { ...archive.organization!, folders: [folder, { ...folder, id: "folder_empty", importPath: "empty" }] },
	};
	const restore = context(incoming, empty, { mode: "restore" });
	planSources(restore);
	assert.deepEqual(restore.sources, new Map([[id, id], ["chat_missing", "chat_missing"]]));
	const receipt = structuredClone(restore.receipt); // The planner bypasses mergeNotes on restore.
	assert.deepEqual({ ...empty, ...mergeNotes(restore) }, incoming);
	const deleted = context(incoming, empty, { receipt });
	planSources(deleted);
	const result = mergeNotes(deleted);
	assert.deepEqual(deleted.deletedSources, new Set([id]));
	assert.deepEqual(result.sessions, [{ chatId: "chat_missing", foldedAt: at }]);
	assert.deepEqual(result.sources, {});
	assert.deepEqual(result.organization, { version: 1, folders: [], placements: {} });
	assert.match(deleted.warnings.join(" "), /deleted/);
});

test("plan only graph-owned missing groups, preserve chat routes and never turn reservations into incoming IDs", () => {
	const point = (chatId: string) => ({ chatId, messageId: "" });
	const node = { id: "n_a", name: "A", statement: "A", aliases: [], createdAt: at, provenance: [point("chat_moved"), point("src_lost")] };
	const incoming: ArchiveGraph = {
		...empty, nodes: [node, { ...node, id: "n_b", provenance: [] }],
		chains: [{ id: "arg_a", premises: ["n_a"], conclusion: "n_b", provenance: [point("chat_chain")], createdAt: at }],
		organization: { version: 1, folders: [], placements: { chat_placed: { folderId: null }, chat_moved: { folderId: null } } },
		coverage: [{ chatId: "chat_coverage", tokens: 1, fp: "a".repeat(64), foldedAt: at }],
		sessions: [{ chatId: "chat_checkpoint", foldedAt: at }],
	};
	const missing = ["src_lost", "chat_chain", "chat_placed", "chat_coverage", "chat_checkpoint"];
	const route = ["chat_moved", "chat_target"] as const;
	const ctx = context(incoming, empty, {
		reservedSources: new Set([...missing, "chat_target", "chat_local_only"]), sources: new Map([route]),
	});
	planSources(ctx);
	assert.deepEqual(new Set(ctx.sources.keys()), new Set([...missing, "chat_moved"]));
	assert.equal(ctx.sources.get("chat_moved"), "chat_target");
	for (const raw of missing) {
		const mapped = ctx.sources.get(raw)!;
		assert.notEqual(mapped, raw);
		assert.match(mapped, raw.startsWith("src_") ? /^src_/ : /^chat_/);
		assert.ok(ctx.reservedSources.has(mapped));
	}
	const result = mergeNotes(ctx);
	assert.equal(result.sources, undefined);
	assert.deepEqual(result.organization?.placements, { chat_target: { folderId: null }, [ctx.sources.get("chat_placed")!]: { folderId: null } });
	assert.deepEqual(result.sessions, [{ chatId: ctx.sources.get("chat_checkpoint"), foldedAt: at }]);
	const replay = context(incoming, { ...empty, ...result }, { receipt: ctx.receipt, sources: new Map([route]), reservedSources: ctx.reservedSources });
	planSources(replay);
	assert.deepEqual(replay.sources, ctx.sources);
});

test("distinct evidence at the same path gets an unoccupied native path hash, remapped checkpoints and its own display override", () => {
	const first = `Imported/${originId}/topic.md`, second = `Imported/${originId}/topic-2.md`;
	const copy = `Imported/${originId}/topic-3.md`, copyId = nativeId(copy);
	const local: ArchiveGraph = {
		...archive, sources: {
			[id]: { ...note, contentFp: "different" },
			[nativeId(first)]: { ...note, id: nativeId(first), filePath: first },
		},
		organization: { version: 1, folders: [], placements: { [id]: { folderId: null, name: "Local" } } },
	};
	const expected = structuredClone(local);
	const ctx = context(archive, local, { reservedSources: new Set([nativeId(second)]) });
	planSources(ctx);
	const result = mergeNotes(ctx);
	assert.equal(ctx.sources.get(id), copyId);
	assert.deepEqual(result.sources, { ...local.sources, [copyId]: { ...note, id: copyId, filePath: copy } });
	assert.deepEqual(result.organization?.placements, { ...local.organization!.placements, [copyId]: { folderId: folder.id, name: "My topic" } });
	assert.deepEqual(result.sessions, [checkpoint, checkpoint, ...archive.sessions.map(row => ({ ...row, chatId: copyId }))]);
	assert.deepEqual(local, expected);
	validateGraph({ ...empty, ...result });
	const replay = context(archive, { ...empty, ...result }, { receipt: structuredClone(ctx.receipt) });
	planSources(replay);
	assert.deepEqual(mergeNotes(replay), result);
});

test("verified notes union compatible usage in local order, fork unequal same-start usage, then replay either branch", () => {
	const initial = context(archive);
	planSources(initial);
	const installed = mergeNotes(initial);
	const extra = { ...run, startedAt: 15 }, localRun = { ...run, startedAt: 20 };
	const local = { ...empty, ...installed, sources: { [id]: { ...note, extractions: [run, localRun] } } };
	const incoming = { ...archive, sources: { [id]: { ...note, extractions: [run, extra] } } };
	const extension = context(incoming, local, { receipt: initial.receipt });
	planSources(extension);
	const merged = mergeNotes(extension);
	assert.deepEqual(merged.sources, { [id]: { ...note, extractions: [run, localRun, extra] } });
	const conflict = { ...archive, sources: { [id]: { ...note, extractions: [{ ...run, durationMs: 42 }] } } };
	const fork = context(conflict, { ...empty, ...merged }, { receipt: initial.receipt });
	planSources(fork);
	const split = mergeNotes(fork);
	const sibling = nativeId(`Imported/${originId}/topic.md`);
	assert.deepEqual(split.sources?.[id], merged.sources?.[id]);
	assert.deepEqual(split.sources?.[sibling]?.extractions, conflict.sources[id]!.extractions);
	for (const snapshot of [incoming, conflict]) {
		const replay = context(snapshot, { ...empty, ...split }, { receipt: initial.receipt });
		planSources(replay);
		assert.deepEqual(mergeNotes(replay), split);
	}
});

test("child-first folder collisions remap parents and placements while preserving curated local names, moves and import paths", () => {
	const local: ArchiveGraph = {
		...archive, organization: {
			version: 1, folders: [folder, { ...folder, id: "folder_shared", name: "Moved", parentId: folder.id, importPath: "moved" }],
			placements: { [id]: { folderId: "folder_shared", name: "Renamed" } },
		},
	};
	const incoming: ArchiveGraph = {
		...archive, organization: {
			version: 1, folders: [
				{ ...folder, id: "folder_child", parentId: folder.id, importPath: "source/child" },
				{ ...folder, createdAt: later }, { ...folder, id: "folder_shared" },
			], placements: { [id]: { folderId: null }, chat_a: { folderId: folder.id } },
		},
	};
	const ctx = context(incoming, local, { sources: new Map([["chat_a", "chat_b"]]) });
	planSources(ctx);
	const merged = mergeNotes(ctx);
	const parent = merged.organization!.folders[3]!;
	assert.match(parent.id, /^folder_[0-9a-f-]{36}$/);
	assert.deepEqual(parent, { id: parent.id, name: "A", createdAt: later, parentId: null });
	assert.deepEqual(merged.organization!.folders.slice(0, 3), [...local.organization!.folders, { ...incoming.organization!.folders[0], parentId: parent.id }]);
	assert.deepEqual(merged.organization!.placements, { ...local.organization!.placements, chat_b: { folderId: parent.id } });
	assert.match(ctx.warnings.join(" "), /importPath/);
	validateGraph({ ...empty, ...merged });
	const replay = context(incoming, { ...empty, ...merged }, { receipt: ctx.receipt, sources: new Map([["chat_a", "chat_b"]]) });
	planSources(replay);
	assert.deepEqual(mergeNotes(replay), merged);
});

test("checkpoint multiset uses mapped row maxima and encounter order; empty imports preserve every local sidecar", () => {
	const chat = { chatId: "chat_b", foldedAt: later };
	const local = { ...archive, sessions: [checkpoint, chat, chat] };
	const incoming = { ...archive, sessions: [checkpoint, { chatId: "chat_a", foldedAt: later }, { ...checkpoint, foldedAt: later }, checkpoint] };
	const ctx = context(incoming, local, { sources: new Map([["chat_a", "chat_b"]]) });
	planSources(ctx);
	const merged = mergeNotes(ctx);
	assert.deepEqual(merged.sessions, [...local.sessions, { ...checkpoint, foldedAt: later }, checkpoint]);
	const noop = context(empty, { ...empty, ...merged });
	planSources(noop);
	assert.deepEqual(mergeNotes(noop), merged);
});

test("a free legacy ID cannot claim an occupied path, and generating its copy cannot displace another incoming note", () => {
	const occupied = `Imported/${originId}/topic.md`;
	const legacy = { ...note, id: "src_legacy", importedAt: later };
	const other = { ...note, id: "src_other", filePath: occupied };
	const incoming = { ...empty, sources: { src_legacy: legacy, src_other: other } };
	const ctx = context(incoming, archive);
	planSources(ctx);
	const path = `Imported/${originId}/topic-2.md`;
	const copy = nativeId(path);
	assert.deepEqual(mergeNotes(ctx).sources, {
		[id]: note, [copy]: { ...legacy, id: copy, filePath: path }, src_other: other,
	});
});
