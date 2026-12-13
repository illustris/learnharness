import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall, type ToolCall } from "@earendil-works/pi-ai";
import { NextRequest } from "next/server";
import type { UserPaths } from "../config.ts";
import type { ArchivePresentation, ExportReview, ImportReview, ImportResult } from "../src/core/learning-archives.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

// Both the config module and the server barrel have import-time effects.
const root = mkdtempSync(join(tmpdir(), "lh-archive-routes-"));
process.env.LH_DATA_DIR = root;
process.env.LH_AUTH_FILE = join(root, "auth.json");
writeFileSync(process.env.LH_AUTH_FILE, "{}");
process.env.LH_OIDC_ISSUER = "https://issuer.invalid/archives";
process.env.LH_OIDC_CLIENT_ID = "archive-tests";
delete process.env.LH_DESKTOP_SERVER;
delete process.env.LH_DESKTOP_API_SECRET;
delete process.env.LH_OIDC_STATE_KEY;
const fetch = globalThis.fetch;
let calls = 0;
globalThis.fetch = async () => { calls++; throw Error("Unexpected network request"); };
after(() => {
	globalThis.fetch = fetch;
	rmSync(root, { recursive: true, force: true });
	assert.equal(calls, 0);
});

const { runAs, setRequestUserForTests, NOT_SIGNED_IN } = await import("../src/server/request-user.ts");
const { userPaths } = await import("../config.ts");
const { proxy } = await import("../proxy.ts");
const { setSessionVerifierForTests } = await import("../src/server/hosted-sessions.ts");
const { subscribe } = await import("../src/core/event-bus.ts");
const { claimWorkspaceUse } = await import("../src/core/workspace-use.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { recoverStaleJobs, listJobs } = await import("../src/server/jobs.ts");
const { activityFeed } = await import("../src/server/observability.ts");
const { graphStore } = await import("../src/store/graph.ts");
const { newAnswerResult, newUserMessage } = await import("../src/core/native-messages.ts");
const { stage } = await import("../src/store/learning-archives/records.ts");
const { snapshot } = await import("../src/server/learning-archives/manifest.ts");
const { writeArchive } = await import("../src/server/learning-archives/codec.ts");
const { POST: prepare } = await import("../app/api/learning-archives/export/preview/route.ts");
const { POST: download } = await import("../app/api/learning-archives/export/route.ts");
const { POST: start } = await import("../app/api/learning-archives/uploads/route.ts");
const { PUT, GET, DELETE } = await import("../app/api/learning-archives/uploads/[id]/route.ts");
const { POST: preview, GET: page } = await import("../app/api/learning-archives/uploads/[id]/preview/route.ts");
const { POST: suggest } = await import("../app/api/learning-archives/uploads/[id]/suggest/route.ts");
const { POST: apply } = await import("../app/api/learning-archives/uploads/[id]/apply/route.ts");
const { POST: resume } = await import("../app/api/chats/[id]/archive-resume/route.ts");
const { GET: detail, PUT: rename } = await import("../app/api/chats/[id]/route.ts");
const { POST: dismiss } = await import("../app/api/chats/[id]/dismiss/route.ts");
const { POST: turn } = await import("../app/api/chat/route.ts");

function user() {
	const sub = randomUUID();
	const paths = runAs({ sub }, () => userPaths());
	writeFileSync(paths.authFile, "{}");
	return { sub, ...paths };
}
type User = UserPaths & { sub: string };
const origin = "http://localhost:3000";
const base = "/api/learning-archives";
const at = "2026-01-01T00:00:00.000Z";
const chunk = 4 * 1024 * 1024;
const params = (id: string) => ({ params: Promise.resolve({ id }) });
function request(path: string, method: string, body?: unknown, extra: Record<string, string> = {}) {
	const binary = body instanceof Uint8Array;
	return new Request(origin + path, { method,
		headers: { origin, "content-type": binary ? "application/octet-stream" : "application/json", ...extra },
		body: binary ? new Uint8Array(body) : typeof body === "string" ? body : JSON.stringify(body),
	});
}
async function as<T>(u: User, fn: () => Promise<T>) {
	setRequestUserForTests({ sub: u.sub });
	try { return await fn(); } finally { setRequestUserForTests(undefined); }
}
const endpoints = {
	prepare: [prepare, "POST", "export/preview"], download: [download, "POST", "export"], start: [start, "POST", "uploads"],
	put: [PUT, "PUT", "uploads/:id"], status: [GET, "GET", "uploads/:id"], cancel: [DELETE, "DELETE", "uploads/:id"],
	preview: [preview, "POST", "uploads/:id/preview"], page: [page, "GET", "uploads/:id/preview"],
	suggest: [suggest, "POST", "uploads/:id/suggest"], apply: [apply, "POST", "uploads/:id/apply"],
} as const;
type Endpoint = keyof typeof endpoints;
async function route(u: User, key: Endpoint, body?: unknown, id = "", query = "", headers = {}) {
	const [handler, method, path] = endpoints[key];
	const req = request(`${base}/${path.replace(":id", id)}${query}`, method, body, headers);
	const response = await as(u, () => handler(req, params(id)));
	assert.equal(response.headers.get("cache-control"), "no-store", key);
	assert.equal(response.headers.get("x-content-type-options"), "nosniff", key);
	return response;
}
async function json<T>(response: Promise<Response>): Promise<T> {
	const res = await response;
	if (res.status !== 200) assert.fail(`${res.status}: ${await res.text()}`);
	return res.json();
}
async function refused(response: Promise<Response>, status: number, code?: string) {
	const res = await response;
	const body = await res.json();
	assert.equal(res.status, status, JSON.stringify(body).slice(0, 250));
	assert.ok(body.error && body.code);
	if (code) assert.equal(body.code, code);
	assert.ok(!JSON.stringify(body).includes(root));
	assert.doesNotMatch(JSON.stringify(body), /PRIVATE_/);
	return body;
}
async function begin(u: User, size: number) {
	const info = await json<{ uploadId: string; chunkSize: number }>(route(u, "start", { size }));
	assert.equal(info.chunkSize, chunk);
	return info.uploadId;
}
async function upload(u: User, bytes: Buffer) {
	const id = await begin(u, bytes.length);
	for (let offset = 0; offset < bytes.length; offset += chunk) {
		const part = bytes.subarray(offset, offset + chunk);
		assert.deepEqual(await json(route(u, "put", part, id, `?offset=${offset}`)), { nextOffset: offset + part.length });
	}
	return id;
}
async function exportBytes(u: User, selection: unknown = { scope: "workspace" }) {
	const { exportId } = await json<ExportReview>(route(u, "prepare", selection));
	const res = await route(u, "download", { exportId });
	if (!res.ok) assert.fail(await res.text());
	assert.equal(res.headers.get("content-type"), "application/zip");
	assert.match(res.headers.get("content-disposition")!, /^attachment; filename="?learnharness\.lharchive"?$/);
	const bytes = Buffer.from(await res.arrayBuffer());
	assert.equal(Number(res.headers.get("content-length")), bytes.length);
	return bytes;
}
function save(u: User, id: string, messages: LhMessage[] = [], title = id) {
	mkdirSync(u.chats, { recursive: true });
	writeFileSync(join(u.chats, `${id}.json`), JSON.stringify({ id, title, createdAt: at, updatedAt: at, messages }));
}
const read = (u: User, id: string) => runAs(u, () => chatStore.getChat(id));
const node = (id: string, statement = id) => ({ id, statement, name: id, createdAt: at, aliases: [], provenance: [] });

test("hosted proxy refuses unsigned archive requests; every write checks Origin before parsing", async t => {
	setSessionVerifierForTests(async () => undefined);
	t.after(() => setSessionVerifierForTests(undefined));
	const u = user();
	for (const key of Object.keys(endpoints) as Endpoint[]) {
		const [, method, path] = endpoints[key];
		const res = await proxy(new NextRequest(`${origin}${base}/${path.replace(":id", randomUUID())}`, { method }));
		assert.equal(res.status, 401, key);
		assert.deepEqual(await res.json(), { error: NOT_SIGNED_IN });
		assert.equal(res.headers.get("cache-control"), "no-store");
		if (method !== "GET") await refused(route(u, key, method === "DELETE" ? undefined : "{", randomUUID(), "", { origin: "https://other.invalid" }), 403, "forbidden");
	}
	await refused(route(u, "start", { size: 1 }, "", "", { "sec-fetch-site": "cross-site" }), 403);
	assert.deepEqual(readdirSync(u.data), ["auth.json"]);
});

test("strict JSON, selection, size and ownership checks; empty workspace remains exportable", async () => {
	const u = user();
	for (const chatIds of [[], ["missing"], ["../bad"], ["x", "x"]]) {
		await refused(route(u, "prepare", { scope: "sessions", chatIds }), 400, "invalid_choices");
	}
	await refused(route(u, "prepare", { scope: "workspace", sub: "other" }), 400);
	await refused(route(u, "start", '{"size":1,"size":2}'), 400, "invalid_body");
	for (const size of [0, -1, 1.5, "42"]) await refused(route(u, "start", { size }), 400);
	await refused(route(u, "start", { size: 128 * 1024 * 1024 + 1 }), 413, "archive_limit");
	await refused(route(u, "start", " ".repeat(chunk + 1)), 413, "archive_limit");
	await refused(route(u, "start", "{}", "", "", { "content-length": String(chunk + 1) }), 413);
	const id = await upload(u, await exportBytes(u));
	const review = await json<ImportReview>(route(u, "preview", {}, id));
	assert.equal(review.mode, "restore");
	assert.deepEqual(review.sessions, []);
	assert.deepEqual((await json<ImportResult>(route(u, "apply", { previewId: review.previewId }, id))).sessionIds, []);
});

test("chunks commit whole at the advertised offset, support resume, reject replay and cancel cleanly", async () => {
	const u = user(), other = user();
	const id = await begin(u, chunk + 2);
	const part = Buffer.alloc(chunk, 3);
	const put = (offset: number, bytes: Buffer, headers = {}) => route(u, "put", bytes, id, `?offset=${offset}`, headers);
	const offset = async () => (await json<{ nextOffset: number }>(route(u, "status", undefined, id))).nextOffset;
	assert.equal(await offset(), 0);
	assert.equal((await refused(put(chunk, part), 409, "upload_offset")).expectedOffset, 0);
	await refused(put(0, part.subarray(1)), 400);
	await refused(put(0, part, { "content-type": "text/plain" }), 400);
	await refused(put(0, part.subarray(1), { "content-length": String(chunk) }), 400);
	await refused(put(0, Buffer.alloc(chunk + 1)), 413);
	await refused(put(0, part, { "content-length": String(chunk + 1) }), 413);
	assert.equal(await offset(), 0);
	assert.deepEqual(await json(put(0, part)), { nextOffset: chunk });
	const active = await refused(route(u, "start", { size: 3 }), 409, "upload_active");
	assert.equal(active.uploadId, id);
	assert.equal(active.nextOffset, chunk);
	const otherId = await begin(other, 1);
	assert.notEqual(otherId, id);
	await refused(route(other, "put", Buffer.alloc(2), id, `?offset=${chunk}`), 404);
	await refused(route(other, "cancel", undefined, id), 404);
	await refused(route(other, "status", undefined, id), 404);
	await refused(route(u, "preview", {}, id), 400);
	assert.equal((await refused(put(0, part), 409, "upload_offset")).nextOffset, chunk);
	await refused(put(chunk, Buffer.alloc(1)), 400);
	await refused(put(chunk, Buffer.alloc(3)), 413);
	assert.equal(await offset(), chunk);
	assert.deepEqual(await json(put(chunk, Buffer.alloc(2))), { nextOffset: chunk + 2 });
	await refused(route(u, "preview", {}, id), 422, "invalid_archive");
	assert.deepEqual(await json(route(u, "cancel", undefined, id)), { cancelled: true });
	await refused(route(u, "status", undefined, id), 404);
	await json(route(u, "cancel", undefined, await begin(u, 1)));
	await json(route(other, "cancel", undefined, otherId));
});

test("inactivity expires staged exports and uploads, but successful access extends the lease", async t => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
	const u = user();
	const { exportId } = await json<ExportReview>(route(u, "prepare", { scope: "workspace" }));
	const id = await begin(u, 1);
	t.mock.timers.tick(20 * 60_000);
	await json(route(u, "status", undefined, id));
	t.mock.timers.tick(11 * 60_000);
	await refused(route(u, "download", { exportId }), 404);
	await json(route(u, "status", undefined, id));
	t.mock.timers.tick(31 * 60_000);
	await refused(route(u, "status", undefined, id), 404);
	await json(route(u, "cancel", undefined, await begin(u, 1)));
});

test("export freezes the reviewed cut; replaced previews and foreign operations cannot apply or recover success", async t => {
	const src = user(), dst = user(), other = user();
	save(src, "chat_a", [], "Reviewed");
	const { exportId } = await json<ExportReview>(route(src, "prepare", { scope: "workspace" }));
	const originFile = join(src.data, ".learning-archives", "origin.json");
	assert.ok(!existsSync(originFile));
	save(src, "chat_a", [], "Later");
	await refused(route(other, "download", { exportId }), 404);
	const zip = await route(src, "download", { exportId });
	assert.equal(zip.status, 200);
	const id = await upload(dst, Buffer.from(await zip.arrayBuffer()));
	assert.ok(existsSync(originFile));
	const first = await json<ImportReview>(route(dst, "preview", {}, id));
	assert.equal(first.sessions[0]!.title, "Reviewed");
	assert.ok(!read(dst, "chat_a"));
	const { previewId } = await json<ImportReview>(route(dst, "preview", { mode: "merge" }, id));
	assert.notEqual(first.previewId, previewId);
	await refused(route(dst, "apply", { previewId: first.previewId }, id), 404);
	await refused(route(dst, "apply", { previewId, records: [] }, id), 400);
	await refused(route(other, "preview", {}, id), 404);
	await refused(route(other, "page", undefined, id, `?previewId=${previewId}&section=sessions&page=0`), 404);
	await refused(route(other, "suggest", { previewId, page: 0 }, id), 404);
	await refused(route(other, "apply", { previewId }, id), 404);
	const events: string[] = [], foreign: string[] = [];
	t.after(runAs(dst, () => subscribe(e => { events.push(e.type); })));
	t.after(runAs(other, () => subscribe(e => { foreign.push(e.type); })));
	const commit = () => route(dst, "apply", { previewId }, id);
	const result = await json<ImportResult>(commit());
	assert.deepEqual(result.sessionIds, ["chat_a"]);
	assert.equal(read(dst, "chat_a")?.title, "Reviewed");
	assert.equal(read(src, "chat_a")?.title, "Later");
	assert.deepEqual(foreign, []);
	assert.equal(events.filter(e => e === "workspace-imported").length, 1);
	assert.ok(events.includes("record-changed") && events.includes("chats-changed"));
	const committed = events.slice();
	await refused(route(dst, "status", undefined, id), 404);
	assert.deepEqual(await json(commit()), result);
	assert.deepEqual(events, committed);
	await refused(route(other, "apply", { previewId }, id), 404);
	await refused(route(dst, "apply", { previewId }, randomUUID()), 404);
	assert.ok(!existsSync(join(dst.data, ".learning-archives", "origin.json")));
	assert.ok(!existsSync(join(root, "chats")));
});

test("active owner refuses a cut; a rename without updatedAt or a new graph file invalidates Apply", async () => {
	const src = user(), dst = user();
	save(src, "chat_incoming"); save(dst, "chat_local");
	const id = await upload(dst, await exportBytes(src));
	for (const options of [{ mode: "restore" }, { mode: "merge", graph: "omit", enablePrompts: true },
		{ sessionActions: { chat_incoming: { action: "advance" } } }, { sessionActions: { chat_unknown: { action: "skip" } } },
		{ links: [{ id: "n_a", linkTo: "n_invented" }] }, { root: "PRIVATE_PATH" }]) {
		await refused(route(dst, "preview", options, id), 400, "invalid_choices");
	}
	const review = () => json<ImportReview>(route(dst, "preview", {}, id));
	const commit = (r: ImportReview) => route(dst, "apply", { previewId: r.previewId }, id);
	const first = await review();
	const release = runAs(dst, claimWorkspaceUse);
	try {
		await refused(commit(first), 409, "workspace_busy");
		await refused(route(dst, "prepare", { scope: "workspace" }), 409, "workspace_busy");
		await exportBytes(src);
	} finally { release(); }
	await json(as(dst, () => rename(request("/api/chats/chat_local", "PUT", { title: "Edited" }), params("chat_local"))));
	assert.equal(read(dst, "chat_local")!.updatedAt, at);
	await refused(commit(first), 409, "preview_stale");
	const second = await review();
	runAs(dst, () => graphStore.appendNode(node("n_local")));
	await refused(commit(second), 409, "preview_stale");
	assert.ok(!read(dst, "chat_incoming"));
	assert.ok(!existsSync(join(dst.data, ".learning-archives", "receipts.json")));
	await json(commit(await review()));
	assert.equal(read(dst, "chat_local")!.title, "Edited");
	assert.deepEqual(runAs(dst, () => graphStore.readNodes()), [node("n_local")]);
});

test("both review sections page without omissions; the last session can be skipped and the last node manually linked", async () => {
	const src = user(), dst = user();
	const ids = Array.from({ length: 101 }, (_, i) => String(i).padStart(3, "0"));
	for (const id of ids) save(src, `chat_${id}`);
	runAs(src, () => graphStore.rewriteLedgers({ nodes: ids.map(id => node(`n_${id}`, `Sums in arithmetic ${id}`)) }));
	runAs(dst, () => graphStore.appendNode(node("n_local", "Arithmetic sums")));
	const id = await upload(dst, await exportBytes(src));
	const review = await json<ImportReview>(route(dst, "preview", {}, id));
	const { previewId } = review;
	assert.equal(review.counts.nodesTotal, 101);
	assert.equal(review.counts.sessionsTotal, 101);
	const get = (section: string, n: number) => route(dst, "page", undefined, id, `?previewId=${previewId}&section=${section}&page=${n}`);
	for (const section of ["sessions", "nodes"] as const) {
		assert.equal(review[section].length, 100);
		assert.deepEqual(await json(get(section, 0)), { rows: review[section], hasMore: true });
		const last = await json<{ rows: { id: string }[]; hasMore: boolean }>(get(section, 1));
		assert.equal(last.hasMore, false);
		assert.deepEqual([...review[section], ...last.rows].map(row => row.id), ids.map(n => `${section === "sessions" ? "chat" : "n"}_${n}`));
		assert.deepEqual(await json(get(section, 2)), { rows: [], hasMore: false });
	}
	await refused(get("other", 0), 400);
	await refused(get("nodes", -1), 400);
	await refused(route(dst, "suggest", { previewId, page: -1 }, id), 400);
	await refused(route(dst, "suggest", { previewId, page: 0 }, id), 503, "auditor_unavailable");
	assert.deepEqual(await json(get("nodes", 0)), { rows: review.nodes, hasMore: true });
	const next = await json<ImportReview>(route(dst, "preview", { sessionActions: { chat_100: { action: "skip" } }, links: [{ id: "n_100", linkTo: "n_local" }] }, id));
	const result = await json<ImportResult>(route(dst, "apply", { previewId: next.previewId }, id));
	assert.deepEqual(result.sessionIds, ids.slice(0, 100).map(n => `chat_${n}`));
	assert.ok(!read(dst, "chat_100"));
	const nodes = runAs(dst, () => graphStore.readNodes());
	assert.equal(nodes.at(-1)?.id, "n_local");
	assert.equal(nodes.at(-1)?.statement, "Sums in arithmetic 100");
	assert.equal(nodes.find(n => n.statement === "Sums in arithmetic 000")?.id, "n_000");
});

test("corruption and well-formed ZIPs with invalid native records never install even the valid first chat", async t => {
	const src = user(), dst = user();
	save(src, "chat_a"); save(dst, "chat_existing");
	const before = readFileSync(join(dst.chats, "chat_existing.json"));
	async function invalid(bytes: Buffer) {
		const id = await upload(dst, bytes);
		await refused(route(dst, "preview", {}, id), 422, "invalid_archive");
		await json(route(dst, "cancel", undefined, id));
		assert.deepEqual(readdirSync(dst.chats), ["chat_existing.json"]);
		assert.deepEqual(readFileSync(join(dst.chats, "chat_existing.json")), before);
		// The live jobs reader can initialize its empty directory during capture.
		assert.deepEqual(existsSync(dst.jobs) ? readdirSync(dst.jobs) : [], []);
	}
	const zip = await exportBytes(src);
	await invalid(zip.subarray(0, -1));
	const dir = mkdtempSync(join(root, "malformed-"));
	const good = await stage(dir, "chat", "chat_a", readFileSync(join(src.chats, "chat_a.json")));
	const record = { id: "chat_b", title: "PRIVATE_CONTENT", createdAt: at, updatedAt: at, messages: [] };
	for (const bad of [
		{ ...record, version: 99 }, { ...record, version: 3, archive: { importedMessageIds: [], importedJobIds: [] } },
		{ ...record, messages: [{ id: "m", role: "custom", customType: "probe-handoff", content: "", display: true, details: { chatId: "chat_b" }, timestamp: 1 }] },
		{ ...record, imageSnapshots: { ["0".repeat(64)]: { data: "YWJj", width: 1, height: 1, mimeType: "image/png" } } },
		{ id: "job_b", chatId: "chat_a", kind: "research", status: "running", activity: "PRIVATE_CONTENT", toolCallId: "c", createdAt: at, updatedAt: at },
	]) {
		const member = await stage(dir, bad.id === "job_b" ? "job" : "chat", bad.id, JSON.stringify(bad));
		const file = join(dir, randomUUID());
		await writeArchive(snapshot("workspace", randomUUID(), [good, member]), file, t.signal);
		await invalid(readFileSync(file));
	}
});

test("receipt ancestry advances, skips older history and tracks a divergent fork on its next export", async () => {
	const src = user(), dst = user();
	const a = newUserMessage("A"), b = newUserMessage("B"), c = newUserMessage("C");
	const d = newUserMessage("D"), e = newUserMessage("E");
	const key = "chat_branch";
	save(dst, key, [a, b]);
	async function transfer(messages: LhMessage[], status: string, action: string, fork = false) {
		save(src, key, messages);
		const id = await upload(dst, await exportBytes(src, { scope: "sessions", chatIds: [key] }));
		const opts = fork ? { sessionActions: { [key]: { action: "fork" } } } : {};
		const { sessions: [row], previewId } = await json<ImportReview>(route(dst, "preview", opts, id));
		assert.equal(row!.status, status);
		assert.equal(row!.action, action);
		const result = await json<ImportResult>(route(dst, "apply", { previewId }, id));
		assert.deepEqual(result.sessionIds, action === "skip" ? [] : [row!.targetId]);
		return row!.targetId!;
	}
	await transfer([a, b, c], "fast-forward", "advance");
	await transfer([a, b, c], "identical", "skip");
	await transfer([a], "destination-ahead", "skip");
	await transfer([a, b, d], "diverged", "skip");
	const fork = await transfer([a, b, d], "diverged", "fork", true);
	assert.notEqual(fork, key);
	assert.equal(await transfer([a, b, d, e], "fast-forward", "advance"), fork);
	assert.equal(await transfer([a, b, d, e], "identical", "skip"), fork);
	assert.deepEqual(read(dst, key)!.messages, [a, b, c]);
	assert.deepEqual(read(dst, fork)!.messages, [a, b, d, e]);
	assert.deepEqual(readdirSync(dst.chats).sort(), [key + ".json", fork + ".json"].sort());
});

test("imported deliveries, handoffs and continuations stay held; resume is scoped, token-bound and idempotent", async () => {
	const src = user(), dst = user(), other = user();
	function call(name: string, args: ToolCall["arguments"]): LhMessage {
		return { ...fauxAssistantMessage([fauxToolCall(name, args, { id: name })], { stopReason: "toolUse" }), id: `call_${name}` };
	}
	function result(name: string, text: string): LhMessage {
		return { role: "toolResult", id: `result_${name}`, toolCallId: name, toolName: name, timestamp: 1, isError: false, content: [{ type: "text", text }], details: { ok: true } };
	}
	const q = call("quiz", { type: "check", nodeId: "sum", question: "2 + 2?", correctAnswer: "4", explanation: "Two pairs.", options: [{ label: "4" }, { label: "5" }] });
	save(src, "chat_job", [call("research", {}), result("research", "Dispatched (job job_pending)."), q]);
	mkdirSync(src.jobs, { recursive: true });
	writeFileSync(join(src.jobs, "job_pending.json"), JSON.stringify({ id: "job_pending", kind: "research", toolCallId: "research", chatId: "chat_job",
		createdAt: at, updatedAt: at, activity: "finished", status: "done", delivery: { kind: "result", status: "pending" }, result: { brief: "Two pairs", sources: [] } }));
	save(src, "chat_probe", [call("probe_done", { assessment: { strands: [{ strand: "Addition", assessment: "Ready" }] } }), result("probe_done", "Concluded.")]);
	const id = "chat_answer";
	save(src, id, [q, newAnswerResult("quiz", "quiz", { kind: "quiz", questionText: "2 + 2?", answers: [], dontKnow: true, answeredAt: at })]);
	const bytes = await exportBytes(src);
	const uploadId = await upload(dst, bytes);
	const review = await json<ImportReview>(route(dst, "preview", {}, uploadId));
	assert.equal(review.counts.paused, 3);
	assert.ok(review.sessions.every(s => s.held));
	await json(route(dst, "apply", { previewId: review.previewId }, uploadId));
	const open = (chatId: string) => json<ArchivePresentation & { archive?: unknown }>(
		as(dst, () => detail(request(`/api/chats/${chatId}`, "GET"), params(chatId))));
	runAs(dst, () => {
		recoverStaleJobs();
		assert.deepEqual(activityFeed().jobs, []);
		assert.equal(listJobs("chat_job")[0]?.delivery?.status, "pending");
	});
	const job = await open("chat_job");
	assert.ok(job.archiveHold);
	assert.equal(job.archiveHold.pendingJobs, 1);
	assert.equal(job.archiveDeliveryPending, true);
	assert.equal((await open("chat_probe")).archiveHold?.handoff, true);
	const saved = await open(id);
	assert.equal(saved.archive, undefined);
	assert.ok(saved.archiveHold);
	assert.equal(saved.archiveHold.continuation, true);
	const holdId = saved.archiveHold.id;
	assert.equal((await open(id)).archiveHold?.id, holdId);
	const release = (u: User, token: string, from = origin) => as(u, () => resume(request(`/api/chats/${id}/archive-resume`, "POST", { holdId: token }, { origin: from }), params(id)));
	await refused(release(other, holdId), 404);
	await refused(release(dst, holdId, "https://other.invalid"), 403);
	await refused(release(dst, job.archiveHold.id), 412, "archive_held");
	await refused(as(dst, () => turn(request("/api/chat", "POST", { chatId: id, input: { type: "continue" } }))), 412, "archive_held");
	await refused(as(dst, () => dismiss(request(`/api/chats/${id}/dismiss`, "POST", {}), params(id))), 412, "archive_held");
	await exportBytes(dst);
	assert.equal((await open(id)).archiveHold?.id, holdId);
	assert.equal((await json<{ released: boolean }>(release(dst, holdId))).released, true);
	assert.equal((await json<{ released: boolean }>(release(dst, holdId))).released, false);
	const again = await upload(dst, bytes);
	const repeat = await json<ImportReview>(route(dst, "preview", {}, again));
	assert.ok(repeat.sessions.every(s => s.status === "identical" && s.action === "skip"));
	await json(route(dst, "apply", { previewId: repeat.previewId }, again));
	assert.equal((await open(id)).archiveHold, undefined);
	assert.deepEqual((await open("chat_job")).archiveHold, job.archiveHold);
	assert.deepEqual(read(dst, "chat_job")!.messages, read(src, "chat_job")!.messages);
});

test("a delayed chunk excludes a second writer and cancellation cannot publish a partial body", async () => {
	const u = user();
	const id = await begin(u, 2);
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	// A zero high-water mark makes pull the proof that the handler is inside the write.
	const body = new ReadableStream<Uint8Array>({
		async pull(controller) {
			started.resolve();
			await finish.promise;
			controller.enqueue(Uint8Array.of(1, 2));
			controller.close();
		},
	}, { highWaterMark: 0 });
	const init = { method: "PUT", headers: { "content-type": "application/octet-stream", origin }, body, duplex: "half" };
	const request = new Request(`${origin}${base}/uploads/${id}?offset=0`, init);
	const first = as(u, () => PUT(request, params(id)));
	try {
		await Promise.race([started.promise, first.then(res => assert.fail(`Body was not read: ${res.status}`))]);
		await refused(route(u, "put", Uint8Array.of(3, 4), id, "?offset=0"), 409, "workspace_busy");
		assert.deepEqual(await json(route(u, "status", undefined, id)), { nextOffset: 0 });
		assert.deepEqual(await json(route(u, "cancel", undefined, id)), { cancelled: true });
	} finally { finish.resolve(); }
	await refused(first, 400);
	await refused(route(u, "status", undefined, id), 404);
	assert.ok(!existsSync(join(u.data, ".learning-archives", "staging", id)));
});
