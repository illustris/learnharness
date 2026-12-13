import type { ChatRecord, ChatSettings, PlanBlockData, SideChatThread } from "./contracts/chat.ts";
import type { JobRecord, SteerDetails } from "./contracts/jobs.ts";
import type { LhMessage } from "./native-messages.ts";

export const archiveKinds = ["chat", "job", "nodes", "chains", "sessions", "coverage", "sources", "organization", "positions", "render", "graph-format", "settings", "prompt", "theme", "drawing-pad", "rich-code-blocks", "flashcards", "flashcard-source"] as const;
export type ArchiveKind = typeof archiveKinds[number];
export interface ArchiveKey { kind: ArchiveKind; id: string }
export interface ArchiveEntry extends ArchiveKey { bytes: number; sha256: string }
export interface ArchiveManifest {
	format: "learnharness-archive"; version: 1; appVersion: string; originId: string;
	scope: "workspace" | "sessions"; entries: ArchiveEntry[]; omissions: string[];
}
export type ArchiveSelection = {scope:"workspace"} | {scope:"sessions"; chatIds:string[]};
export type ArchiveCounts = Record<string, number>;
export interface ArchiveNode {id:string; name:string; statement:string}
export interface ArchiveReport {counts:ArchiveCounts; warnings:string[]; omissions:string[]; dependencies:ArchiveNode[]}
export interface ExportReview extends ArchiveReport {exportId:string}
export type SessionStatus = "new" | "identical" | "fast-forward" | "destination-ahead" | "diverged";
export type ArchiveAction = "create" | "advance" | "skip" | "fork";
export interface ArchiveLink {id:string; linkTo:string}
export interface ImportOptions {
	mode?:"restore"|"merge"; graph?:"preserve"|"omit"; enablePrompts?:boolean;
	sessionActions?:Record<string,{action:ArchiveAction; targetId?:string}>; links?:ArchiveLink[];
}
export interface SessionReview {
	id:string; title:string; status:SessionStatus; reasons:string[]; choices:ArchiveAction[]; action:ArchiveAction;
	targetId?:string; targets?:string[]; held?:boolean;
}
export interface NodeReview extends ArchiveNode {targetId:string; suggestions: string[]}
export interface ImportReview extends ArchiveReport {
	previewId:string; mode:"restore"|"merge"; canRestore:boolean; canApply:boolean;
	sessions:SessionReview[]; nodes:NodeReview[]; destinations:ArchiveNode[];
	prompts:{id:string;text:string;enabled:boolean}[]; auditor?:string;
}
export interface ImportResult {counts:ArchiveCounts; warnings:string[]; sessionIds:string[]; uncovered:string[]}
export interface ArchiveHold {id:string; pendingJobs:number; handoff:boolean; continuation:boolean}
export interface ArchivePresentation {archiveHold?:ArchiveHold; importedMessageIds?:string[]; archiveDeliveryPending?:boolean}

export interface SessionBundle { chat: ChatRecord; jobs: JobRecord[] }
export interface SessionComparison {
	status: SessionStatus;
	reasons: string[];
	merged?: SessionBundle;
	optIn?: boolean;
}
export interface SessionReceipt {
	source: Record<string, string>;
	destination: Record<string, string>;
	prefix: string[];
	snapshot: string;
}

/** JSON key order is immaterial. An absent component needs its own digest,
 * distinct from every possible JSON value (including null and "undefined"). */
export function archiveCanonical(value: unknown): string {
	return JSON.stringify(value, (_key, v) => v && typeof v === "object" && !Array.isArray(v)
		? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
		: v) ?? "undefined";
}

/** Complete source evidence, not a record to write back to the store. */
export function normalizedSession({ chat, jobs }: SessionBundle) {
	const { version: _version, archive: _archive, updatedAt: _activity, ...record } = chat as ChatRecord & { archive?: unknown };
	return {
		chat: {
			...record, kind: chat.kind ?? "teach", settings: chat.settings ?? {},
			turns: chat.turns ?? [], extractions: chat.extractions ?? [],
			sideChats: chat.sideChats ?? [], imageSnapshots: chat.imageSnapshots ?? {},
		},
		jobs: jobs.map(({ updatedAt: _activity, ...job }) => job),
	};
}

function invertible(message: LhMessage): SteerDetails | undefined {
	if (message.role !== "custom" || message.customType !== "subagent-steer") return;
	const details = message.details as SteerDetails;
	if (details.kind === "demo" || details.kind === "visual") return details;
}

/** Only the learner's inversion switch can change on a saved native message. */
export function comparableHistory({ chat }: SessionBundle): unknown[] {
	return chat.messages.map(message => {
		const details = invertible(message);
		if (!details?.ui) return message;
		const { inverted: _inverted, ...ui } = details.ui;
		const { ui: _ui, ...rest } = details;
		return { ...message, details: Object.keys(ui).length ? { ...rest, ui } : rest };
	});
}

/** Keep missing settings and unpinned switches as explicit entries. A server
 * receipt hashes each value separately, before serializing the hash map. */
export function sessionComponents({ chat }: SessionBundle): Record<string, unknown> {
	const fields: Record<string, unknown> = {
		title: chat.title, tree: chat.tree,
		"settings.model": chat.settings?.model, "settings.thinkingLevel": chat.settings?.thinkingLevel,
	};
	for (const thread of chat.sideChats ?? []) fields[`open:${thread.id}`] = thread.open;
	for (const message of chat.messages) {
		const details = invertible(message);
		if (details) fields[`inverted:${message.id}`] = details.ui?.inverted;
	}
	return fields;
}

function same(a: unknown, b: unknown): boolean {
	return a === b || archiveCanonical(a) === archiveCanonical(b);
}

/** A plan block freezes presentation state, not node summaries or tree
 * version. Those must instead match the full successful result exactly. */
function provesNewTree(chat: ChatRecord, start: number): boolean {
	const tree = chat.tree;
	if (!tree) return false;
	let callId: string | undefined;
	let block: PlanBlockData | undefined;
	for (let i = start; i < chat.messages.length; i++) {
		const message = chat.messages[i]!;
		if (message.role === "toolResult" && message.toolName === "plan_init" && !message.isError) {
			const details = message.details as { ok?: boolean; tree?: unknown } | undefined;
			if (details?.ok !== true) continue;
			callId = same(details.tree, tree) ? message.toolCallId : undefined;
			block = undefined;
		} else if (callId && message.role === "custom" && message.customType === "plan-block") {
			const marker = message.details as { planCallId: string; block: PlanBlockData };
			if (marker.planCallId === callId) block = marker.block;
		}
	}
	return block?.kind === "full" && same(block.edges, tree.edges)
		&& same(block.nodes.map(({ id, title }) => ({ id, title })), tree.nodes.map(({ id, title }) => ({ id, title })));
}

function provesDelivery(job: JobRecord, message: LhMessage): boolean {
	if (message.role !== "custom" || message.id !== `steer_${job.id}`) return false;
	const details = message.details as SteerDetails;
	if (details.jobId !== job.id || details.kind !== job.kind || details.toolCallId !== job.toolCallId) return false;
	// Legacy terminal records have no delivery state; check their outcome
	// against any existing marker without creating a delivery obligation.
	const kind = job.delivery?.kind ?? (job.result !== undefined ? "result" : job.error === "Aborted by learner" ? "abort" : "failure");
	switch (kind) {
		case "result": return message.customType === "subagent-steer" && job.result !== undefined && same(details.result, job.result);
		case "abort": return message.customType === "subagent-abort" && details.aborted === true && job.error === "Aborted by learner";
		case "failure": return message.customType === "subagent-abort" && job.error !== undefined && details.failure === job.error;
		default: return false;
	}
}

/** Compare validated bundles in the same ID space. The caller supplies its
 * receipt hash function; core itself has no dependency on a crypto runtime. */
export function compareSession(
	local: SessionBundle | undefined, incoming: SessionBundle, base?: SessionReceipt,
	hash: (value: unknown) => string = archiveCanonical,
): SessionComparison {
	if (!local) return { status: "new", reasons: [], merged: incoming };
	const a = local.chat, b = incoming.chat;
	if (a.id !== b.id || a.createdAt !== b.createdAt || (a.kind ?? "teach") !== (b.kind ?? "teach")) {
		return { status: "diverged", reasons: ["Different session identity or kind."] };
	}
	const left = comparableHistory(local), right = comparableHistory(incoming);
	const shared = Math.min(left.length, right.length);
	for (let i = 0; i < shared; i++) {
		if (!same(left[i], right[i])) return { status: "diverged", reasons: ["Native message histories differ."] };
	}
	if (base && (base.prefix.length > left.length || base.prefix.some((digest, i) => digest !== hash(left[i])))) {
		return { status: "diverged", reasons: ["Destination no longer has the accepted history."] };
	}
	const older = right.length < left.length;
	let added = right.length > left.length;
	let ahead = older;
	const conflicts = new Set<string>();
	const edits = new Set<string>();
	const chat = { ...a };

	// A previously filtered source pin and the resulting destination pin can
	// legitimately differ. Compare each against its own accepted value.
	function take(key: string, label: string, current: unknown, next: unknown): boolean {
		if (same(current, next)) return false;
		if (base && base.source[key] === hash(next)) {
			if (base.destination[key] !== hash(current)) ahead = true;
			return false;
		}
		if (base ? base.destination[key] === hash(current) && right.length >= base.prefix.length
			: key === "tree" && provesNewTree(b, shared)) {
			edits.add(label);
			return true;
		}
		conflicts.add(`Conflicting ${label}.`);
		return false;
	}

	if (take("title", "title", a.title, b.title)) chat.title = b.title;
	if (take("tree", "plan", a.tree, b.tree)) {
		if (b.tree) chat.tree = b.tree;
		else delete chat.tree;
	}
	const settings: ChatSettings = { ...a.settings };
	for (const field of ["model", "thinkingLevel"] as const) {
		const next = b.settings?.[field];
		if (!take(`settings.${field}`, field === "model" ? "model choice" : "thinking level", settings[field], next)) continue;
		if (next === undefined) delete settings[field];
		else Object.assign(settings, { [field]: next });
	}
	if (Object.keys(settings).length) chat.settings = settings;
	else delete chat.settings;

	chat.messages = a.messages.map((message, i) => {
		if (i >= shared) return message;
		const details = invertible(message);
		const next = b.messages[i]!;
		return details && take(`inverted:${message.id}`, "artifact inversion", details.ui?.inverted, invertible(next)?.ui?.inverted)
			? next : message;
	});
	for (let i = shared; i < right.length; i++) chat.messages.push(b.messages[i]!);

	// A keyed log is not a transcript. Preserve destination order and append
	// unseen records in source order, even when both logs have grown.
	function union<T>(current: T[], next: T[], key: (item: T) => string | number, label: string,
		resolve?: (one: T, two: T) => T): T[] {
		const rows = new Map(current.map(row => [key(row), row]));
		let common = 0;
		for (const row of next) {
			const id = key(row), prior = rows.get(id);
			if (prior === undefined) {
				added = true;
				rows.set(id, row);
			} else {
				common++;
				if (resolve) rows.set(id, resolve(prior, row));
				else if (!same(prior, row)) conflicts.add(`Conflicting ${label}.`);
			}
		}
		if (common < current.length) ahead = true;
		return [...rows.values()];
	}
	if (b.turns || a.turns) chat.turns = union(a.turns ?? [], b.turns ?? [], row => row.id, "turn usage");
	if (b.extractions || a.extractions) chat.extractions = union(a.extractions ?? [], b.extractions ?? [], row => row.startedAt, "extraction usage");
	if (b.imageSnapshots || a.imageSnapshots) {
		chat.imageSnapshots = Object.fromEntries(union(Object.entries(a.imageSnapshots ?? {}), Object.entries(b.imageSnapshots ?? {}), row => row[0], "image snapshot"));
	}

	function mergeThread(one: SideChatThread, two: SideChatThread): SideChatThread {
		const count = Math.min(one.messages.length, two.messages.length);
		if (one.createdAt !== two.createdAt || !same(one.anchor, two.anchor) || !same(one.contextSnapshot, two.contextSnapshot)
			|| one.messages.some((message, i) => i < count && !same(message, two.messages[i]))) {
			conflicts.add("Conflicting side conversation history.");
			return one;
		}
		const longer = two.messages.length > one.messages.length;
		if (longer) added = true;
		if (one.messages.length > count) ahead = true;
		const open = take(`open:${one.id}`, "side conversation state", one.open, two.open) ? two.open : one.open;
		return { ...(longer ? two : one), open };
	}
	if (b.sideChats || a.sideChats) {
		chat.sideChats = union(a.sideChats ?? [], b.sideChats ?? [], row => row.id, "side conversation", mergeThread);
		const ids = new Set(chat.messages.map(message => message.id));
		for (const thread of chat.sideChats) for (const message of thread.messages) {
			if (ids.has(message.id)) conflicts.add("Reused message identity across conversations.");
			ids.add(message.id);
		}
	}

	const markers = new Map<string, LhMessage>();
	if (local.jobs.length || incoming.jobs.length) {
		for (const message of chat.messages) if (message.role === "custom") markers.set(message.id, message);
	}
	const jobs = union(local.jobs, incoming.jobs, job => job.id, "job", (one, two) => {
		const { updatedAt: _a, delivery: before, ...first } = one;
		const { updatedAt: _b, delivery: after, ...second } = two;
		if (before?.kind !== after?.kind || !same(first, second)) {
			conflicts.add("Conflicting job content.");
			return one;
		}
		if (before?.status === after?.status) return one;
		if (before?.status === "delivered") {
			ahead = true;
			return one;
		}
		added = true;
		return two;
	});
	// Either bundle can contain a historical steer but no job file. The
	// union may rejoin them; never leave an already-delivered result pending.
	for (const [index, job] of jobs.entries()) {
		const marker = markers.get(`steer_${job.id}`);
		if (!marker) {
			if (job.delivery?.status === "delivered") conflicts.add("Missing job delivery evidence.");
			continue;
		}
		if (!provesDelivery(job, marker)) {
			conflicts.add("A historical delivery does not match its job.");
		} else if (job.delivery?.status === "pending") {
			jobs[index] = { ...job, delivery: { ...job.delivery, status: "delivered" } };
			added = true;
		}
	}

	if (older && (added || edits.size)) conflicts.add("An older transcript has independent changes. Import as a fork to keep them.");
	if (conflicts.size) return { status: "diverged", reasons: [...conflicts] };
	if (!added && !edits.size) return ahead
		? { status: "destination-ahead", reasons: ["Destination has later history or local changes."] }
		: { status: "identical", reasons: [] };
	if (Date.parse(b.updatedAt) > Date.parse(a.updatedAt)) chat.updatedAt = b.updatedAt;
	const reasons = [...edits].map(label => `Update ${label}.`);
	if (!added) reasons.push("Only metadata differs. Review before advancing; this may restore an older value.");
	return { status: "fast-forward", reasons, merged: { chat, jobs }, ...(!added && { optIn: true }) };
}
