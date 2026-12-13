import type { ChatRecord } from "../../core/contracts/chat.ts";
import { parseFilePaths } from "../../core/file-paths.ts";
import { preparePluginSubmissionImage } from "../../core/plugin-submissions.ts";
import { detectSupportedImageMimeType } from "../../agent/image-processing/mime.mjs";
import { checkImageDimensions, MAX_LEARNER_IMAGE_BYTES } from "../../agent/tools/learner-image-dimensions.ts";
import { exact, object } from "./json.ts";
import { ArchiveError, bound, digest, fileId, valid } from "./records.ts";

type Row = Record<string, unknown>;
const portable = {
	id:true, title:true, createdAt:true, updatedAt:true, messages:true, imageSnapshots:true,
	kind:true, tree:true, turns:true, extractions:true, settings:true, sideChats:true, version:true,
} satisfies Record<keyof Omit<ChatRecord, "archive">, true>;
const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const string = (v: unknown): v is string => typeof v === "string";
const name = (v: unknown): v is string => string(v) && !!v.trim();
const bool = (v: unknown) => typeof v === "boolean";
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const positive = (v: unknown) => count(v) && v > 0;
const amount = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
function date(v: unknown) {
	if (!string(v) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(v) || !Number.isFinite(Date.parse(v))) return false;
	const day = v.slice(0, 10);
	return new Date(day).toISOString().startsWith(day);
}
const strings = (v: unknown) => Array.isArray(v) && v.every(string);
function list(value: unknown): unknown[] { valid(Array.isArray(value)); return value; }
function optional(row: Row, check: (v:unknown)=>boolean, ...keys:string[]) {
	for (const key of keys) if (key in row) valid(check(row[key]));
}
function unique(ids: Set<string>, id: unknown): asserts id is string {
	valid(name(id) && !ids.has(id));
	ids.add(id);
}

function steps(stage: Row) {
	valid(name(stage.model));
	for (const step of list(stage.steps)) {
		exact(step, ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "cacheWrite1hTokens", "reasoningTokens"]);
		valid(Object.values(step).every(count));
	}
}
export function validateExtractions(value: unknown): void {
	const starts = new Set<number>();
	for (const run of list(value === undefined ? [] : value)) {
		exact(run, ["startedAt", "at", "durationMs", "stats", "stages"]);
		valid(count(run.startedAt) && !starts.has(run.startedAt) && date(run.at) && amount(run.durationMs));
		starts.add(run.startedAt);
		if (run.stats !== undefined) {
			exact(run.stats, ["nodes", "chains", "droppedChains"]);
			valid(count(run.stats.nodes) && Object.values(run.stats).every(count));
		}
		exact(run.stages, ["extractor", "auditor"]);
		for (const stage of [run.stages.extractor, run.stages.auditor]) {
			exact(stage, ["model", "steps"]);
			steps(stage);
		}
	}
}

function usage(u: unknown) {
	const buckets = ["input", "output", "cacheRead", "cacheWrite"];
	exact(u, [...buckets, "cacheWrite1h", "reasoning", "imageOutput", "totalTokens", "cost"]);
	valid([...buckets, "totalTokens"].every(k => count(u[k])));
	optional(u, count, "cacheWrite1h", "reasoning", "imageOutput");
	const cost = u.cost;
	exact(cost, [...buckets, "total", "totalFromProvider"]);
	valid([...buckets, "total"].every(k => amount(cost[k])));
	optional(cost, bool, "totalFromProvider");
}

// Validate the stored DAG without recreating it or doing a graph search per edge.
function plan(tree: unknown, block = false) {
	exact(tree, block ? ["kind", "at", "current", "nodes", "edges"] : ["version", "nodes", "edges"]);
	const nodes = new Map<string, { parents:number; children:Set<string> }>();
	for (const node of list(tree.nodes)) {
		exact(node, ["id", "title", block ? "status" : "summary"]);
		valid(name(node.id) && name(node.title) && !nodes.has(node.id));
		if (block) valid(node.status === "current" || node.status === "visited" || node.status === "upcoming");
		else optional(node, string, "summary");
		nodes.set(node.id, {parents:0, children:new Set()});
	}
	if (block) valid(tree.kind === "full" && date(tree.at) && (tree.current === null || (name(tree.current) && nodes.has(tree.current))));
	else valid(count(tree.version));
	for (const edge of list(tree.edges)) {
		exact(edge, ["from", "to"]);
		valid(name(edge.from) && name(edge.to));
		const from = nodes.get(edge.from), to = nodes.get(edge.to);
		valid(from && to && !from.children.has(edge.to));
		from.children.add(edge.to);
		to.parents++;
	}
	const ready = Array.from(nodes.values()).filter(n => !n.parents);
	for (const node of ready) for (const id of node.children) {
		const child = nodes.get(id)!;
		if (--child.parents === 0) ready.push(child);
	}
	valid(ready.length === nodes.size);
}

function image(value: unknown, snapshotId?: string) {
	const snapshot = snapshotId !== undefined;
	exact(value, snapshot ? ["data", "mimeType", "width", "height"] : ["type", "data", "mimeType"]);
	valid(name(value.data) && name(value.mimeType));
	bound(Buffer.byteLength(value.data, "base64"), MAX_LEARNER_IMAGE_BYTES);
	if (snapshot) valid(value.mimeType === "image/png" || value.mimeType === "image/jpeg");
	else preparePluginSubmissionImage(value);
	const bytes = Buffer.from(value.data, "base64");
	valid(bytes.toString("base64") === value.data && detectSupportedImageMimeType(bytes) === value.mimeType);
	const dimensions = checkImageDimensions(bytes, value.mimeType);
	if (snapshot) valid(snapshotId === digest(bytes) && dimensions.width === value.width && dimensions.height === value.height);
}
function channels(value: unknown, keys: string[]) {
	if (value === undefined) return;
	exact(value, keys);
	for (const channel of Object.values(value)) for (const item of list(channel)) image(item);
}
function shownImage(details: unknown, pool: Row, warnings: string[]) {
	exact(details, ["path", "caption", "mimeType", "snapshotId", "width", "height"]);
	valid(name(details.path) && name(details.snapshotId) && /^[0-9a-f]{64}$/.test(details.snapshotId));
	optional(details, string, "caption");
	valid(positive(details.width) && positive(details.height) && (details.mimeType === "image/png" || details.mimeType === "image/jpeg"));
	const saved = pool[details.snapshotId];
	if (saved === undefined) warnings.push("A historical image snapshot is missing. Its original file is not included.");
	else valid(object(saved) && details.width === saved.width && details.height === saved.height && details.mimeType === saved.mimeType);
}

function sideMessages(value: unknown, ids: Set<string>, replies: Set<string>, update = false) {
	for (const m of list(value)) {
		valid(object(m) && (m.role === "assistant" || m.role === "user"));
		const fields = ["role", "id", "at", "text", "requestId"];
		if (update) fields.push("append");
		exact(m, fields.concat(m.role === "assistant" ? ["model", "error", "stopped", "pending"] : ["quotes", "quoteCitations"]));
		unique(ids, m.id);
		valid(date(m.at) && string(m.text));
		optional(m, strings, "quotes", "quoteCitations");
		optional(m, string, "error", "model", "requestId");
		optional(m, bool, "stopped", "pending", "append");
		if (m.role === "assistant") replies.add(m.id);
	}
}

function sideThreads(value: unknown, ids:Set<string>, replies:Set<string>, prose:Map<string,number>) {
	const threads = new Set<string>();
	for (const thread of list(value)) {
		exact(thread, ["id", "anchor", "open", "createdAt", "messages", "contextSnapshot"]);
		unique(threads, thread.id);
		valid(bool(thread.open) && date(thread.createdAt));
		const a = thread.anchor;
		exact(a, ["messageId", "partId", "blockIndex", "blockText"]);
		valid(name(a.messageId) && name(a.partId) && count(a.blockIndex) && name(a.blockText));
		const prefix = `${a.messageId}-t`;
		const index = a.partId.slice(prefix.length);
		valid(a.partId.startsWith(prefix) && /^\d+$/.test(index) && Number(index) < (prose.get(a.messageId) ?? 0));
		sideMessages(thread.messages, ids, replies);
		if (thread.contextSnapshot !== undefined) sideMessages(thread.contextSnapshot, new Set(), new Set());
	}
	return threads;
}

// Only host envelopes are interpreted. Schema and submission values came from
// strictJson and remain inert JSON; native plugin readers compile schemas.
function plugin(value: Row) {
	valid(name(value.pluginId) && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.pluginId));
	valid(name(value.typeId) && fileId.test(value.typeId) && name(value.label));
}
function identity(value: Row, pose: Row) {
	valid(value.pluginId === pose.pluginId && value.typeId === pose.typeId && value.contractVersion === pose.contractVersion);
}
function outcome(value: unknown, required: boolean) {
	if (!required) return valid(value === undefined);
	exact(value, ["error", "result"]);
	valid(Object.keys(value).length === 1 && (string(value.error) || "result" in value));
}
function occurrence(value: unknown, owner:string, index:number, call:Row) {
	exact(value, ["messageId", "contentIndex", "toolCallId", "toolName"]);
	valid(value.messageId === owner && value.contentIndex === index && value.toolCallId === call.id && value.toolName === call.name);
}
function question(q:unknown, owner:string, index:number, call:Row, ids:Set<string>) {
	const fields = ["protocolVersion", "requiresGrading", "pluginId", "typeId", "label", "variant"];
	valid(object(q));
	plugin(q);
	valid(q.protocolVersion === 1 ? !("requiresGrading" in q) : q.protocolVersion === 2 && q.requiresGrading === true);
	valid(q.variant === "probe" || q.variant === "teach");
	if (!("questionId" in q)) {
		exact(q, fields);
		return undefined;
	}
	exact(q, fields.concat("questionId", "occurrence", "contractVersion", "input", "questionSchema", "answerSchema", "showThinking", "requiresAnswerRefinement"));
	unique(ids, q.questionId);
	occurrence(q.occurrence, owner, index, call);
	valid(positive(q.contractVersion) && object(q.questionSchema) && object(q.answerSchema) && bool(q.showThinking) && bool(q.requiresAnswerRefinement));
	const input = q.input;
	exact(input, q.variant === "teach" ? ["question", "payload", "type", "nodeId"] : ["question", "payload"]);
	valid(name(input.question) && "payload" in input);
	if (q.variant === "teach") valid(name(input.nodeId) && (input.type === "check" || input.type === "predict"));
	return q;
}
type Call = { owner:string; index:number; block:Row; pose?:Row | undefined };
function answer(m:Row, call:Call, d:unknown) {
	const pose = call.pose;
	valid(pose && object(d) && !m.isError && d.questionId === pose.questionId);
	occurrence(m.lhQuestionOccurrence, call.owner, call.index, call.block);
	if (d.kind === "plugin-question-cancelled") {
		exact(d, ["kind", "questionId", "occurrence", "reason"]);
		occurrence(d.occurrence, call.owner, call.index, call.block);
		valid(d.reason === "dismissed" || d.reason === "incompatible" || d.reason === "unreadable-protocol");
		return;
	}
	exact(d, ["kind", "questionId", "pluginId", "typeId", "contractVersion", "answer", "grading", "thinking", "readingThinking", "images", "answeredAt"]);
	valid(d.kind === "plugin-question" && "answer" in d && date(d.answeredAt));
	identity(d, pose);
	optional(d, string, "thinking", "readingThinking");
	outcome(d.grading, pose.requiresGrading === true);
	const allowed = ["answer"];
	if (pose.showThinking) allowed.push("thinking"); else valid(d.thinking === undefined);
	if (object(pose.input) && pose.input.type === "check") allowed.push("readingThinking"); else valid(d.readingThinking === undefined);
	channels(d.images, allowed);
}
function problem(p:unknown, problems:Map<string,Row>) {
	exact(p, ["protocolVersion", "problemId", "pluginId", "typeId", "label", "contractVersion", "input", "problemSchema", "submissionSchema", "requiresSubmissionRefinement", "requiresProcessing"]);
	plugin(p);
	valid(p.protocolVersion === 1 && name(p.problemId) && !problems.has(p.problemId) && positive(p.contractVersion));
	valid(object(p.problemSchema) && object(p.submissionSchema) && bool(p.requiresSubmissionRefinement) && bool(p.requiresProcessing));
	const input = p.input;
	exact(input, ["statement", "mode", "target", "modelSolution", "payload"]);
	valid(name(input.statement) && name(input.modelSolution) && "payload" in input);
	valid(input.mode === "recall" || input.mode === "composition" || input.mode === "discrimination");
	optional(input, strings, "target");
	problems.set(p.problemId, p);
}
function submission(d:Row, problems:Map<string,Row>) {
	exact(d, ["kind", "problemId", "pluginId", "typeId", "contractVersion", "submission", "thinking", "images", "processing", "submittedAt"]);
	valid(d.kind === "plugin-problem-submission" && name(d.problemId) && "submission" in d && string(d.thinking) && date(d.submittedAt));
	const pose = problems.get(d.problemId);
	valid(pose);
	identity(d, pose);
	outcome(d.processing, pose.requiresProcessing === true);
	channels(d.images, ["submission", "thinking"]);
}

function marker(m: Row, chatId:string, seen:Set<string>, planCalls:Set<string>, practiceCalls:Set<string>, problems:Map<string,Row>, sideRefs:Set<string>) {
	const d = m.details;
	valid(object(d) && string(m.content) && bool(m.display));
	switch (m.customType) {
		case "probe-handoff":
			exact(d, ["chatId"]);
			valid(d.chatId === chatId && m.id === `steer_probe_${chatId}`);
			break;
		case "plan-block":
			exact(d, ["planCallId", "block"]);
			valid(name(d.planCallId) && planCalls.has(d.planCallId));
			plan(d.block, true);
			break;
		case "graph-context":
			exact(d, ["propositions", "chains"]);
			valid(strings(d.chains));
			for (const pick of list(d.propositions)) {
				exact(pick, ["id", "name", "statement"]);
				valid(name(pick.id) && string(pick.name) && string(pick.statement));
			}
			break;
		case "subagent-steer":
		case "subagent-abort": {
			const steer = m.customType === "subagent-steer";
			exact(d, ["jobId", "kind", "toolCallId", "ui", ...(steer ? ["result"] : ["aborted", "failure"])]);
			valid(name(d.jobId) && fileId.test(d.jobId) && name(d.toolCallId) && name(d.kind) && ["research", "visual", "demo", "pdf", "plugin"].includes(d.kind));
			valid(steer ? object(d.result) : d.aborted === true ? d.failure === undefined : d.aborted === undefined && name(d.failure));
			if (d.ui !== undefined) {
				exact(d.ui, ["inverted"]);
				optional(d.ui, bool, "inverted");
			}
			break;
		}
		case "practice-next": exact(d, []); break;
		case "problem-dismissed":
		case "practice-thinking":
			valid(name(d.problemCallId) && practiceCalls.has(d.problemCallId));
			if (m.customType === "problem-dismissed") exact(d, ["problemCallId"]);
			else {
				exact(d, ["problemCallId", "text", "images"]);
				valid(string(d.text));
				if (d.images !== undefined) for (const item of list(d.images)) image(item);
			}
			break;
		case "plugin-problem-submission": submission(d, problems); break;
		case "compaction":
			exact(d, ["firstKeptMessageId", "tokensBefore", "model", "at"]);
			valid(name(d.firstKeptMessageId) && seen.has(d.firstKeptMessageId) && count(d.tokensBefore) && date(d.at));
			optional(d, name, "model");
			break;
		case "side-question":
		case "side-question-told":
			valid(name(d.threadId));
			sideRefs.add(d.threadId);
			if (m.customType === "side-question-told") valid(!("updates" in d));
			valid(!("updates" in d && "snapshot" in d));
			if ("updates" in d) sideMessages(d.updates, new Set(), new Set(), true);
			if ("snapshot" in d) sideMessages(d.snapshot, new Set(), new Set());
			break;
		default: valid(false);
	}
}

const base = ["id", "role", "content", "timestamp"];
function assistant(m: Row) {
	exact(m, base.concat("api", "provider", "model", "responseModel", "responseId", "providerThinkingLevel", "thinkingLevel", "diagnostics", "usage", "stopReason", "deferred", "errorMessage", "rawStopReason", "endTurn", "durationMs", "cliContextWindow", "cliContextUsed", "lhQuestions"));
	valid(name(m.api) && name(m.provider) && name(m.model) && name(m.stopReason) && ["pending", "stop", "length", "toolUse", "error", "aborted", "deferred"].includes(m.stopReason));
	optional(m, string, "responseModel", "responseId", "providerThinkingLevel", "errorMessage", "rawStopReason");
	optional(m, bool, "endTurn");
	optional(m, amount, "durationMs");
	optional(m, positive, "cliContextWindow");
	optional(m, count, "cliContextUsed");
	optional(m, v => string(v) && levels.includes(v), "thinkingLevel");
	usage(m.usage);
	if (m.deferred !== undefined) {
		const h = m.deferred;
		exact(h, ["api", "provider", "modelId", "id", "expiresAt", "pollAfterMs", "data"]);
		valid(name(h.api) && name(h.provider) && name(h.modelId) && name(h.id));
		optional(h, count, "expiresAt", "pollAfterMs");
	}
	if (m.diagnostics !== undefined) for (const d of list(m.diagnostics)) {
		exact(d, ["type", "timestamp", "error", "details"]);
		valid(name(d.type) && count(d.timestamp));
		optional(d, object, "details");
		if (d.error !== undefined) {
			exact(d.error, ["name", "message", "stack", "code"]);
			valid(string(d.error.message));
			optional(d.error, string, "name", "stack");
			optional(d.error, v => string(v) || typeof v === "number", "code");
		}
	}
}
function result(m:Row) {
	exact(m, base.concat("toolName", "toolCallId", "details", "usage", "nestedCalls", "isError", "durationMs", "lhQuestionOccurrence"));
	valid(bool(m.isError));
	optional(m, amount, "durationMs");
	if (m.usage !== undefined) usage(m.usage);
	if (m.nestedCalls !== undefined) {
		exact(m.nestedCalls, ["calls", "complete"]);
		valid(bool(m.nestedCalls.complete));
		for (const child of list(m.nestedCalls.calls)) {
			exact(child, ["id", "name", "status", "arguments", "argumentsBytes", "durationMs", "error"]);
			valid(name(child.id) && name(child.name) && (child.status === "ok" || child.status === "error" || child.status === "unfinished"));
			optional(child, object, "arguments");
			optional(child, count, "argumentsBytes");
			optional(child, amount, "durationMs");
			optional(child, string, "error");
		}
	}
}

export function validateChat(chat: unknown, id: string, warnings: string[], local = false): asserts chat is ChatRecord {
	try {
		exact(chat, local ? [...Object.keys(portable), "archive"] : Object.keys(portable));
		valid(fileId.test(id) && chat.id === id && string(chat.title) && date(chat.createdAt) && date(chat.updatedAt));
		valid(chat.version === 3 ? local && object(chat.archive) : !("archive" in chat) && (chat.version === undefined || chat.version === 1 || chat.version === 2));
		valid(chat.kind === undefined || chat.kind === "teach" || chat.kind === "practice");
		if (chat.settings !== undefined) {
			exact(chat.settings, ["model", "thinkingLevel"]);
			optional(chat.settings, v => string(v) && levels.includes(v), "thinkingLevel");
			const model = chat.settings.model;
			if (model !== undefined) {
				exact(model, ["provider", "id"]);
				valid(name(model.provider) && name(model.id));
			}
		}
		if (chat.tree !== undefined) plan(chat.tree);
		validateExtractions(chat.extractions);
		const pool = chat.imageSnapshots === undefined ? {} : chat.imageSnapshots;
		valid(object(pool));
		for (const [key, snapshot] of Object.entries(pool)) image(snapshot, key);
		validateHistory(chat, id, pool, warnings);
	} catch (error) {
		if (error instanceof ArchiveError) throw error;
		throw new ArchiveError(422, "invalid_archive", "Invalid native chat record.");
	}
}

function validateHistory(chat: Row, id:string, pool:Row, warnings:string[]) {
	const ids = new Set<string>(), replies = new Set<string>(), sideRefs = new Set<string>();
	const questions = new Set<string>(), problems = new Map<string,Row>();
	const plans = new Set<string>(), practice = new Set<string>(), prose = new Map<string,number>();
	// A provider may reuse IDs. Results consume calls only from the most
	// recent assistant batch; explicit annotations identify the precise slot.
	const batch = new Map<string, Set<Call>>();
	for (const m of list(chat.messages)) {
		valid(object(m) && name(m.id) && !ids.has(m.id) && count(m.timestamp));
		if (m.role === "custom") {
			exact(m, base.concat("customType", "display", "details"));
			marker(m, id, ids, plans, practice, problems, sideRefs);
			if (m.customType === "compaction") replies.add(m.id);
			ids.add(m.id);
			continue;
		}
		ids.add(m.id);
		if (m.role === "user") {
			exact(m, base);
			if (string(m.content)) continue;
		} else if (m.role === "assistant") {
			assistant(m);
			batch.clear();
			replies.add(m.id);
		} else {
			valid(m.role === "toolResult" && name(m.toolCallId) && name(m.toolName));
			result(m);
			const candidates = batch.get(m.toolCallId);
			valid(candidates);
			const binding = m.lhQuestionOccurrence;
			let call:Call | undefined;
			for (const item of candidates) if (item.block.name === m.toolName && (!object(binding) || binding.contentIndex === item.index)) { call = item; break; }
			valid(call);
			candidates.delete(call);
			const d = m.details;
			if (call.pose || binding !== undefined || (object(d) && (d.kind === "plugin-question" || d.kind === "plugin-question-cancelled"))) {
				valid(object(d) && !("pluginProblem" in d));
				answer(m, call, d);
			}
			else if (object(d) && "pluginProblem" in d) {
				valid(!m.isError);
				problem(d.pluginProblem, problems);
				practice.add(m.toolCallId);
			} else if (object(d) && "images" in d && "answeredAt" in d) channels(d.images, ["answer", "thinking", "readingThinking"]);
			if (!m.isError && m.toolName === "show_image") shownImage(d, pool, warnings);
			if (m.toolName === "plan_init" && object(d) && "tree" in d) plan(d.tree);
			if (m.isError && m.toolName === "send_to_user" && object(call.block.arguments) && name(call.block.arguments.message)) prose.set(call.owner, (prose.get(call.owner) ?? 0) - 1);
		}
		const annotations = m.lhQuestions === undefined ? {} : m.lhQuestions;
		valid(object(annotations));
		let annotated = 0, parts = 0;
		for (const [index, b] of list(m.content).entries()) {
			valid(object(b));
			if (b.type === "text") {
				exact(b, ["type", "text", "textSignature"]);
				valid(string(b.text));
				optional(b, string, "textSignature");
				parts++;
			} else if (m.role !== "assistant") image(b);
			else if (b.type === "thinking") {
				exact(b, ["type", "thinking", "thinkingSignature", "redacted"]);
				valid(string(b.thinking));
				optional(b, string, "thinkingSignature");
				optional(b, bool, "redacted");
			} else {
				exact(b, ["type", "name", "id", "arguments", "argumentsError", "namespace", "thoughtSignature"]);
				valid(b.type === "toolCall" && name(b.id) && name(b.name) && object(b.arguments));
				optional(b, string, "argumentsError", "namespace", "thoughtSignature");
				const call:Call = {owner:m.id, index, block:b};
				if (Object.hasOwn(annotations, index)) {
					call.pose = question(annotations[index], m.id, index, b, questions);
					annotated++;
				}
				const group = batch.get(b.id) ?? new Set<Call>();
				group.add(call);
				batch.set(b.id, group);
				if (b.name === "plan_init") plans.add(b.id);
				if (b.name === "problem") practice.add(b.id);
				if (b.name === "send_to_user" && name(b.arguments.message) && m.stopReason !== "error" && m.stopReason !== "aborted") parts++;
			}
		}
		valid(annotated === Object.keys(annotations).length);
		if (m.role === "assistant" && m.stopReason !== "pending") prose.set(m.id, parts);
	}
	const threads = sideThreads(chat.sideChats === undefined ? [] : chat.sideChats, ids, replies, prose);
	for (const ref of sideRefs) valid(threads.has(ref));
	const requests = new Set<string>();
	if (chat.turns !== undefined) for (const turn of list(chat.turns)) {
		exact(turn, ["id", "messageId", "at", "model", "steps"]);
		unique(requests, turn.id);
		valid(name(turn.messageId) && replies.has(turn.messageId) && date(turn.at));
		steps(turn);
	}
}

export function pathReferenceCount(chat: ChatRecord): number {
	let total = 0;
	function scan(text:string) {
		for (const part of parseFilePaths(text)) if (part.kind === "path") total++;
	}
	for (const m of chat.messages) {
		if (m.role === "user") {
			if (string(m.content)) scan(m.content);
			else for (const b of m.content) if (b.type === "text") scan(b.text);
		} else if (m.role === "assistant") {
			for (const b of m.content) if (b.type === "toolCall" && (b.name === "pdf" || b.name === "show_image") && name(b.arguments.path)) total++;
		} else if (m.role === "toolResult" && object(m.details)) {
			if (m.toolName === "show_image" && name(m.details.path)) total++;
			for (const key of ["text", "thinking", "readingThinking", "other"]) {
				const text = m.details[key];
				if (string(text)) scan(text);
			}
		} else if (m.role === "custom" && object(m.details)) {
			const d = m.details;
			if (m.customType === "subagent-steer" && d.kind === "pdf" && object(d.result) && name(d.result.path)) total++;
			if (m.customType === "practice-thinking" && string(d.text)) scan(d.text);
			if (m.customType === "plugin-problem-submission" && string(d.thinking)) scan(d.thinking);
		}
	}
	for (const thread of chat.sideChats ?? []) for (const m of thread.messages) if (m.role === "user") scan(m.text);
	return total;
}
