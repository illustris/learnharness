import { isDeepStrictEqual } from "node:util";
import { isJobLive } from "../../agent/subagents/aborts.ts";
import type { ChatRecord } from "../../core/contracts/chat.ts";
import { isSubagentFailure, type JobKind, type JobRecord, type JobResult } from "../../core/contracts/jobs.ts";
import { exact, object } from "./json.ts";
import { ArchiveError, fileId, valid } from "./records.ts";

const fields = Object.keys({
	id: true, chatId: true, kind: true, toolCallId: true, input: true, delivery: true,
	status: true, activity: true, createdAt: true, updatedAt: true, result: true,
	error: true, usage: true, plugin: true,
} satisfies Record<keyof JobRecord, true>);
const tokens = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "cacheWrite1hTokens", "reasoningTokens"];
const text = (v: unknown): v is string => typeof v === "string" && !!v.trim();
const optionalString = (v: unknown) => v === undefined || typeof v === "string";
const identifier = (v: unknown): v is string => typeof v === "string" && fileId.test(v);
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const page = (v: unknown) => count(v) && v > 0;
const kind = (v: unknown): v is JobKind => v === "research" || v === "visual" || v === "pdf" || v === "demo" || v === "plugin";

function usage(value: unknown, total = false) {
	exact(value, total ? [...tokens, "model", "steps", "calls", "lastStep"] : tokens);
	for (const key of tokens) valid(value[key] === undefined || count(value[key]));
	if (!total) return;
	valid(text(value.model) && count(value.steps));
	if (value.lastStep !== undefined) usage(value.lastStep);
	if (value.calls !== undefined) {
		valid(Array.isArray(value.calls) && value.calls.length === value.steps);
		for (const call of value.calls) usage(call);
	}
}

function result(k: JobKind, r: unknown): asserts r is JobResult {
	switch (k) {
		case "research":
			exact(r, ["brief", "sources"]);
			valid(text(r.brief) && Array.isArray(r.sources));
			for (const source of r.sources) {
				exact(source, ["title", "url"]);
				valid(typeof source.title === "string" && typeof source.url === "string");
			}
			break;
		case "pdf":
			exact(r, ["brief", "path", "question", "pagesRead", "pagesConsulted"]);
			valid(text(r.brief) && typeof r.path === "string" && typeof r.question === "string");
			valid(Array.isArray(r.pagesConsulted) && r.pagesConsulted.every(page));
			valid(Array.isArray(r.pagesRead) && r.pagesRead.every(page));
			break;
		case "demo":
			exact(r, ["title", "html", "tested", "notes"]);
			valid(typeof r.title === "string" && typeof r.html === "string" && r.tested === true && optionalString(r.notes));
			break;
		case "visual": {
			exact(r, ["svg", "notes", "image"]);
			valid(typeof r.svg === "string" && optionalString(r.notes));
			const image = r.image;
			if (image === undefined) break;
			exact(image, ["path", "snapshotId", "page", "crop"]);
			valid(text(image.path) && identifier(image.snapshotId) && (image.page === undefined || page(image.page)));
			if (image.crop !== undefined) {
				exact(image.crop, ["x", "y", "width", "height"]);
				const { x, y, width, height } = image.crop;
				valid(typeof x === "number" && typeof y === "number" && typeof width === "number" && typeof height === "number" &&
					x >= 0 && y >= 0 && width > 0 && height > 0 && x + width <= 1 && y + height <= 1);
			}
			break;
		}
		case "plugin": {
			exact(r, ["pluginId", "toolName", "input", "outcome", "text", "data", "formatError"]);
			valid(text(r.pluginId) && text(r.toolName) && text(r.text) && optionalString(r.formatError));
			const o = r.outcome;
			valid(object(o) && text(o.id));
			if (o.status === "succeeded") {
				exact(o, ["id", "status", "result"]);
				valid(Object.hasOwn(o, "result"));
			} else {
				exact(o, ["id", "status", "error"]);
				valid(o.status === "failed" || o.status === "cancelled" || o.status === "interrupted");
				exact(o.error, ["code", "message"]);
				valid(text(o.error.message) && text(o.error.code) && ["no_result", "max_turns", "timeout", "run_error", "storage_error", "cancelled", "interrupted"].includes(o.error.code));
			}
		}
	}
}

const aborted = "Aborted by learner";
function notice(job: Pick<JobRecord, "result" | "error">) {
	return job.result !== undefined ? "result" : job.error === aborted ? "abort" : "failure";
}

export function validateJob(job: unknown, id: string, local = false): asserts job is JobRecord {
	exact(job, fields);
	valid(identifier(id) && job.id === id && identifier(job.chatId) && text(job.toolCallId) && kind(job.kind));
	valid(typeof job.activity === "string" && optionalString(job.error));
	for (const date of [job.createdAt, job.updatedAt]) valid(text(date) && Number.isFinite(Date.parse(date)));
	if (local && (isJobLive(id) || (job.status === "running" && !job.result))) {
		throw new ArchiveError(409, "workspace_busy", "Wait for background work to finish before exporting.");
	}
	valid(job.status === "done" || job.status === "error" || (local && job.status === "running" && job.delivery === undefined));
	if (job.usage !== undefined) usage(job.usage, true);
	if (job.result !== undefined) {
		result(job.kind, job.result);
		const failed = isSubagentFailure(job.kind, job.result);
		valid(job.status === "running" || failed === (job.status === "error"));
		valid(failed || job.error === undefined);
	} else valid(job.status === "error" && text(job.error));
	if (job.kind === "plugin") {
		const p = job.plugin;
		exact(p, ["pluginId", "toolName", "workerId", "requestId", "taskId", "input", "label"]);
		valid(text(p.pluginId) && text(p.toolName) && text(p.workerId) && text(p.requestId) && optionalString(p.label));
		valid(p.taskId === undefined || text(p.taskId));
		if (job.result !== undefined) {
			const r = job.result;
			valid(object(r) && r.pluginId === p.pluginId && r.toolName === p.toolName && object(r.outcome));
			valid(p.taskId === undefined || p.taskId === r.outcome.id);
		}
	} else valid(job.plugin === undefined);
	if (job.delivery !== undefined) {
		exact(job.delivery, ["kind", "status"]);
		valid(job.delivery.status === "pending" || job.delivery.status === "delivered");
		valid(job.delivery.kind === notice({ result: job.result, error: typeof job.error === "string" ? job.error : undefined }));
	}
}

interface Link { kind: JobKind; toolCallId: string; result?: unknown; error?: string }
function markers(chat: ChatRecord) {
	const byId = new Map<string, Link>();
	for (const m of chat.messages) {
		if (m.role !== "custom" || (m.customType !== "subagent-steer" && m.customType !== "subagent-abort")) continue;
		const d = m.details;
		valid(object(d) && identifier(d.jobId) && kind(d.kind) && text(d.toolCallId));
		valid(m.id === `steer_${d.jobId}` && !byId.has(d.jobId));
		const link: Link = { kind: d.kind, toolCallId: d.toolCallId };
		if (m.customType === "subagent-steer") {
			exact(d, ["jobId", "kind", "toolCallId", "result", "ui"]);
			result(link.kind, d.result);
			link.result = d.result;
			if (d.ui !== undefined) {
				exact(d.ui, ["inverted"]);
				valid((link.kind === "visual" || link.kind === "demo") && (d.ui.inverted === undefined || typeof d.ui.inverted === "boolean"));
			}
		} else {
			exact(d, ["jobId", "kind", "toolCallId", "aborted", "failure"]);
			valid(d.aborted === true ? d.failure === undefined : d.aborted === undefined && text(d.failure) && d.failure !== aborted);
			link.error = d.aborted ? aborted : d.failure as string;
		}
		byId.set(d.jobId, link);
	}
	return byId;
}

export function markerJobIds(chat: ChatRecord): string[] {
	return [...markers(chat).keys()];
}

// A call ID can recur. Bind each dispatch by the job ID in its own acknowledgement.
function dispatches(chat: ChatRecord) {
	const acks = new Map<string, { name: string; call: string; index: number }>();
	const calls = new Map<string, string>();
	for (const [index, m] of chat.messages.entries()) {
		if (m.role === "assistant") {
			for (const part of m.content) if (part.type === "toolCall") calls.set(part.id, part.name);
		}
		if (m.role !== "toolResult" || m.isError) continue;
		const builtin = kind(m.toolName) && m.toolName !== "plugin";
		const ack = (s: unknown) => typeof s === "string" ? /^Dispatched \(job ([^)]+)\)\./.exec(s)?.[1] : undefined;
		const first = m.content[0];
		const id = builtin ? ack(first?.type === "text" && first.text)
			: object(m.details) && m.details.dispatched === true ? m.details.jobId : undefined;
		if (id === undefined) continue;
		valid(identifier(id) && calls.get(m.toolCallId) === m.toolName);
		if (builtin && typeof m.details === "string") valid(ack(m.details) === id);
		const prior = acks.get(id);
		if (prior) valid(prior.name === m.toolName && prior.call === m.toolCallId);
		else acks.set(id, { name: m.toolName, call: m.toolCallId, index });
	}
	return acks;
}

// Inventory validates each record first, permitting running records only on local capture.
export function portableJobs(chat: ChatRecord | undefined, jobs: JobRecord[], warnings: string[]): JobRecord[] {
	const links = chat ? markers(chat) : new Map<string, Link>();
	const acks = chat && dispatches(chat);
	const positions = new Map(chat?.messages.map((m, i) => [m.id, i] as const));
	function check(id: string, link: Link, name?: string) {
		const ack = acks?.get(id);
		valid(ack && ack.call === link.toolCallId);
		if (link.kind !== "plugin") valid(ack.name === link.kind);
		else valid(!kind(ack.name) && (name === undefined || name === ack.name));
		const index = positions.get(`steer_${id}`);
		valid(index === undefined || (links.has(id) && index > ack.index));
	}
	const seen = new Set<string>();
	const projected = jobs.map((stored): JobRecord => {
		valid(!seen.has(stored.id));
		seen.add(stored.id);
		let job = stored;
		if (stored.status === "running") {
			validateJob(stored, stored.id, true);
			const failed = isSubagentFailure(stored.kind, stored.result as JobResult);
			job = { ...stored, status: failed ? "error" : "done", activity: failed ? "failed" : "finished", delivery: { kind: "result", status: "pending" } };
		}
		if (!chat) {
			valid(job.delivery?.status !== "pending");
			return job;
		}
		valid(job.chatId === chat.id);
		check(job.id, job, job.plugin?.toolName);
		const marker = links.get(job.id);
		if (!marker) {
			valid(job.delivery?.status !== "delivered");
			return job;
		}
		valid(marker.kind === job.kind && marker.toolCallId === job.toolCallId && notice(job) === notice(marker));
		valid(marker.result !== undefined ? isDeepStrictEqual(marker.result, job.result) : job.error === marker.error);
		return job.delivery?.status === "pending" ? { ...job, delivery: { ...job.delivery, status: "delivered" } } : job;
	});
	for (const [id, link] of links) {
		if (seen.has(id)) continue;
		check(id, link, object(link.result) && typeof link.result.toolName === "string" ? link.result.toolName : undefined);
		warnings.push(`Missing historical job ${id}; retained its transcript marker.`);
	}
	return projected;
}
