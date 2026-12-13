/**
 * THE SESSION MODEL (Wave D): the chat session's state machine, extracted
 * PURE — no React, one injectable fetch — so the attach/replay/settle/
 * error/abort paths are testable in the repo's node:test world. The React
 * hook (components/session.ts) is a thin adapter: it re-renders on change
 * and projects the view (core/view.ts).
 *
 * ONE VIEW PROTOCOL: every turn is a server-side background process (owner
 * ruling 2026-09-25); this model is a view. Sends POST one explicit input
 * event ({chatId, input}); the response and the reattach stream
 * (GET /api/chats/[id]/stream) are the SAME verbatim AgentEvent SSE,
 * applied by the same function. Status vocabulary (pre-Wave-D parity):
 * ready | submitted | streaming | error.
 */

import { SIGN_IN_REQUIRED, sessionFailure } from "./session-auth.ts";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import {
	ANTIGRAVITY_PROVIDER,
	needsContinuation,
	isNeutralTailMarker,
	importedPluginProblem,
	type ArchivePresentation,
	activeProblemOf,
	activeProblemOccurrenceOf,
	pendingQuestionOf,
	failedResponseAtEnd,
	measuredContextTokens,
	newAnswerResult,
	newNextMessage,
	newProblemDismissedMarker,
	newThinkingMessage,
	newUserMessage,
	projectView,
	continueTranscriptSource,
	sendToUserText,
	writeAheadDismissalConcludeIndex,
	type ChatInput,
	type LhMarkerMessage,
	type LhMessage,
	type LhViewMessage,
	type LiveExecution,
	type QuestionAnswerData,
	type QuestionDraft,
	type TurnUsage,
	type SessionPricing,
} from "../src/core";

import { copyImmutableData, pendingPluginQuestionOf, pluginQuestionCallsOf } from "../src/core/index.ts";
import { pluginQuestionOccurrenceKey, samePluginQuestionOccurrence, type PluginQuestionAnswerState, type PluginQuestionSnapshot, type PluginQuestionOccurrence } from "../src/core/index.ts";

import type { PluginProblemSnapshot, PluginProblemSubmissionState } from "../src/core/index.ts";
import { ClipboardImageDraft } from "./clipboard-images";
import { bindStoredReadContents } from "./stored-read-images";
import { hasUnchangedTranscriptPrefix, isPlayableDemoSteer, keepAssistantTranscriptMounts } from "./transcript-entry-identity";

type NativeQuestionDraft = QuestionDraft & { clipboard?: ClipboardImageDraft };

export interface PluginProblemAvailability { problemId: string; status: "available" | "unavailable" }
export interface PluginProblemDraft { submission: PluginProblemSubmissionState; thinking: string }
export interface PluginQuestionAvailability { questionId: string; status: "available" | "unavailable" }
export interface SessionRecordSnapshot extends ArchivePresentation {
	id?: string;
	createdAt?: string;
	title?: string;
	compacting?: boolean;
	pluginProblemAvailability?: PluginProblemAvailability;
	messages: LhMessage[];
	turnError?: string;
	pluginQuestionAvailability?: PluginQuestionAvailability;
	turnInFlight?: boolean;
	turns?: TurnUsage[];
	pricing?: SessionPricing;
}
export type SessionStatsSnapshot = Pick<SessionRecordSnapshot, "turns" | "pricing">;

export interface SessionRecordReadOptions {
	/** A pre-replay replacement keeps already-visible demo cards mounted. */
	adoption?: "replace" | "append" | "replay" | "none";
	signal?: AbortSignal;
	/** Local React cancellation must be checked after the complete body read. */
	isCurrent?: () => boolean;
	/** Internal pre-replay/terminal reads may replace while status is busy. */
	allowInFlight?: boolean;
	recoveringDrop?: boolean;
	/** Preserve reattach's existing non-OK-record replay fallback. */
	tolerateHttpFailure?: boolean;
}
export interface PluginQuestionDraft { answer: PluginQuestionAnswerState; thinking: string; readingThinking: string }
export type SessionStatus = "ready" | "submitted" | "streaming" | "error";

/** How often to poll turnInFlight while a racing turn runs (409 retry). */
export const TURN_POLL_MS = 500;
/** Give up waiting (a wake turn can run long) and surface the 409. */
export const TURN_WAIT_MAX_MS = 30_000;

export interface SessionModelDeps {
	/** Injectable fetch (tests); defaults to the global. */
	fetch?: typeof globalThis.fetch;
	/** Injectable retry timing (tests). */
	pollMs?: number;
	waitMaxMs?: number;
}

/** A local optimistic id (never a server stamp — absorption and the
 *  settle swap both key on this prefix). */
let localSeq = 0;
function localId(): string {
	return `c_${Date.now().toString(36)}_${(localSeq++).toString(36)}`;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const t = setTimeout(resolve, ms);
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(t);
				reject(new DOMException("Aborted", "AbortError"));
			},
			{ once: true },
		);
	});
}

async function turnInFlight(model: SessionModel): Promise<boolean | null | Response> {
	try {
		const res = await model.fetch(`/api/jobs?chatId=${encodeURIComponent(model.chatId)}`);
		// A refused poll must not keep retrying a submission across sign-in.
		if (res.status === 401) return res;
		if (!res.ok) return null;
		return ((await res.json()) as { turnInFlight?: boolean }).turnInFlight === true;
	} catch {
		return null; // network hiccup: keep waiting, the deadline bounds us
	}
}

const STREAM_DROPPED = "The connection dropped before the turn completed.";

/** Mark transport failures without confusing JSON/application bugs with drops. */
class StreamReadError extends Error {
	constructor(cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
	}
}

/** Wire events; return true ONLY for the explicit completion marker. */
export async function* sseEvents(reader: ReadableStreamDefaultReader<Uint8Array>): AsyncGenerator<Record<string, unknown>, boolean> {
	const decoder = new TextDecoder();
	let buf = "";
	for (;;) {
		let chunk: ReadableStreamReadResult<Uint8Array>;
		try { chunk = await reader.read(); }
		catch (err) { throw new StreamReadError(err); }
		const { done, value } = chunk;
		if (done) return false;
		buf += decoder.decode(value, { stream: true });
		for (;;) {
			const end = buf.indexOf("\n\n");
			if (end === -1) break;
			const event = buf.slice(0, end);
			buf = buf.slice(end + 2);
			const dataLine = event.split("\n").find((l) => l.startsWith("data: "));
			if (!dataLine) continue;
			const data = dataLine.slice("data: ".length);
			if (data === "[DONE]") return true;
			yield JSON.parse(data) as Record<string, unknown>;
		}
	}
}

/** The dangling question call's tool name (the optimistic answer result's
 *  toolName — the server stamps the same from its own record scan). */
export function pendingCallTool(messages: readonly LhMessage[], toolCallId: string): string | null {
	// Match projection's newest-occurrence pairing for pre-uniquifier records.
	for (let mi = messages.length - 1; mi >= 0; mi--) {
		const m = messages[mi]!;
		if (m.role !== "assistant") continue;
		for (let bi = m.content.length - 1; bi >= 0; bi--) {
			const block = m.content[bi]!;
			if (block.type === "toolCall" && block.id === toolCallId) return block.name;
		}
	}
	return null;
}

/**
 * Has the record ABSORBED this optimistic tail entry? The write-ahead
 * normally persists content-identical copies with server-stamped ids — match
 * content, not the (local) id. Image normalization uses the separate temporary
 * POST adoption gate, never weaker byte matching. Only `c_` entries are ever
 * absorbed (live turn content is never dropped).
 */
export function absorbed(m: LhMessage, record: readonly LhMessage[]): boolean {
	if (typeof m.id !== "string" || !m.id.startsWith("c_")) return false;
	const role = (m as { role?: string }).role;
	if (role === "user") {
		const content = (m as { content?: unknown }).content;
		return record.some(
			(r) => (r as { role?: string }).role === "user" && (Array.isArray(content) ? sameDetails((r as { content?: unknown }).content, content) : (r as { content?: unknown }).content === content),
		);
	}
	if (role === "toolResult") {
		const toolCallId = (m as ToolResultMessage).toolCallId;
		return record.some(
			(r) =>
				(r as { role?: string }).role === "toolResult" &&
				(r as ToolResultMessage).toolCallId === toolCallId,
		);
	}
	if (role === "custom") {
		// Markers (the thinking submission, 2026-10-05 — the doubled-card
		// bug: the optimistic practice-thinking card was never absorbed, so
		// the adoption window rendered it beside the write-ahead's server
		// copy for the whole turn). TOTAL over roles by identity key — a
		// marker is itself when its customType AND structured details match;
		// types that never appear optimistically simply never reach here.
		const marker = m as LhMarkerMessage;
		return record.some(
			(r) =>
				(r as { role?: string }).role === "custom" &&
				(r as LhMarkerMessage).customType === marker.customType &&
				sameDetails((r as LhMarkerMessage).details, marker.details),
		);
	}
	return false;
}

/** Structural deep-equal for marker details (JSON-stable payloads — the
 *  constructors mint plain data). */
function sameDetails(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

// The wire carries full partial messages, not the individual token events.
// The last native block is the best available indication of which Markdown
// can still grow. Use its projected step, not the last displayed part:
// projectView moves reasoning above prose and groups several native messages.
function activeMarkdownPartId(message: LhMessage | undefined, view: readonly LhViewMessage[]): string | undefined {
	if (message?.role !== "assistant") return undefined;
	const block = message.content.at(-1);
	const kind = !block || block.type === "thinking" ? "reasoning"
		: block.type === "text" || sendToUserText(block) !== undefined ? "text" : undefined;
	if (!kind) return undefined;
	for (let i = view.length - 1; i >= 0; i--) {
		let candidate: string | undefined;
		const parts = view[i]!.parts;
		for (let j = parts.length - 1; j >= 0; j--) {
			const part = parts[j]!;
			if (part.type === "step-start") {
				if (part.sourceMessageId === message.id) return candidate;
				candidate = undefined;
			} else if (part.type === kind && candidate === undefined) candidate = part.id;
		}
	}
	return undefined;
}

export interface SessionState extends ArchivePresentation {
	archiveResuming: boolean;
	archiveError?: string;
	refresh: "ready" | "reading" | "failed";
	verifiedMount: boolean;
	refreshTicket: number;
	compacting: boolean;
	pluginProblemAvailability?: PluginProblemAvailability;
	messages: LhViewMessage[];
	/** Inline widget owners may bridge this connection's replay gap. Never transcript data. */
	replayDemoIds: readonly string[];
	/** Client-only presentation: the active Markdown part, distinct from turn/tool liveness. */
	activeMarkdownPartId: string | undefined;
	nativeMessages: LhMessage[];
	canonicalMessages: LhMessage[];
	/** Server-read history only; optimistic bubbles are not delivery proof. */
	hasConfirmedConversation: boolean;
	/** Completed conversation usage; null after compaction or before first usage. */
	contextTokens: number | null;
	status: SessionStatus;
	/** Local submission with optional grading/processing, awaiting its POST response. */
	evaluating: boolean;
	reconciliation: "ready" | "syncing" | "failed";
	pluginQuestionAvailability?: PluginQuestionAvailability;
	error: { message: string } | null;
	/** Steers sent but not yet drained (composer steering, 2026-10-03):
	 *  the queued indicator's truth. An entry dies when its id lands in
	 *  the messages (the drain's verbatim events upsert the real card) —
	 *  visibleQueuedSteers is the pure fold. */
	steerQueue: SteerQueueItem[];
}

/** One queued composer steer: the client-minted id (the upsert key) + text. */
export interface SteerQueueItem {
	id: string;
	text: string;
}

/** The indicator's fold (pure): a queued steer stays visible until its id
 *  lands in the message list — from the live stream's upsert, the settle
 *  sync, or a reload. A steer parked server-side (stranded behind a
 *  question) keeps its line: honest "waiting" until the next run drains it. */
export function visibleQueuedSteers(
	queue: readonly SteerQueueItem[],
	messages: readonly LhMessage[],
): SteerQueueItem[] {
	const ids = new Set(messages.map((m) => (m as { id?: string }).id));
	return queue.filter((s) => !ids.has(s.id));
}

export interface SessionModelOptions extends SessionModelDeps, ArchivePresentation {
	initiallyCompacting?: boolean;
	chatId: string;
	createdAt?: string;
	initialMessages: LhMessage[];
	/** Retained, memory-only server failure when reopening a session. */
	initialError?: string;
	/** Fires on every state change (the hook re-renders). */
	onChange?: () => void;
	/** The reattach settled terminal (turn-settled): no turn running, the
	 *  record is current — the caller refetches it. */
	onReattachSettled?: () => void;
}

export class SessionModel {
	readonly chatId: string;
	private readonly createdAt?: string;
	private signInRequired = false;
	/** Injectable fetch (tests); defaults to the global. */
	fetch: typeof globalThis.fetch;
	/** Steers sent but not yet drained (the queued indicator's truth). */
	private steerQueueValue: SteerQueueItem[] = [];
	private readonly pollMs: number;
	private readonly waitMaxMs: number;
	private onReattachSettled?: () => void;
	/** The hook's re-render trigger (set by the adapter). */
	onChange?: () => void;

	// THE STATE: the record (server canon) + the live tail (this client's
	// optimistic appends and the streaming turn's messages). The tail dies
	// at every full sync; the write-ahead absorbs the optimistic entries.
	private base: LhMessage[];
	private importedIds?: ReadonlySet<string>;
	private archive: ArchivePresentation = {};
	private resumingHold?: string;
	private archiveError?: string;
	private refresh: SessionState["refresh"] = "ready";
	private refreshTicket = 0;
	private verifiedMount = false;
	private refreshRevision = 0;
	private compacting: boolean;
	private compactionRevision = 0;
	private serverRunning = false;
	private pausedResult?: string;
	private tail: LhMessage[] = [];
	private questionDrafts = new Map<string, NativeQuestionDraft>();
	private pluginQuestionDrafts = new Map<string, PluginQuestionDraft>();
	private pluginProblemDrafts = new Map<string, PluginProblemDraft>();
	private pluginProblemAvailability?: PluginProblemAvailability;
	private reconciliationValue: SessionState["reconciliation"] = "ready";
	private pluginQuestionAvailability?: PluginQuestionAvailability;
	private reconciliationTask: Promise<boolean> | null = null;
	private reconciliationOwner: AbortController | null = null;
	// Effect reconnections may have no stream owner on either side of stop().
	// Their read tasks still belong to distinct connections, unlike data epochs
	// whose invalidation can legitimately require a current terminal retry.
	private connectionGeneration = 0;
	private reconciliationConnectionGeneration = 0;
	// Shared authority for EVERY canonical GET writer, including independent
	// Chat refreshes. Issuing a read does not invalidate another response:
	// only accepted canonical adoption or an action/stream epoch does.
	private canonicalIssued = 0;
	private canonicalAcknowledged = 0;
	private canonicalEpoch = 0;
	/** Normalized bytes cannot identify an optimistic image entry before its
	 * POST resolves. Defer transcript adoption only for this live HTTP owner. */
	private imagePostOwner: AbortController | null = null;
	private imagePreview: { owner: AbortController; ids: ReadonlySet<string> } | null = null;
	/** Only learner answers submitted through send(), never silent dismissals. */
	private unconfirmedAnswers = new Map<string, string>();
	// The live turn's execution layer (view model mid-turn states):
	private executions = new Map<string, LiveExecution>();
	private streamingIds = new Set<string>();
	private incompleteUsageIds = new Set<string>();
	/** The in-flight assistant message's client id (see applyWireEvent). */
	private streamingMessageId: string | null = null;
	private statusValue: SessionStatus = "ready";
	/** Presentation only; never changes admission, persistence or turn ownership. */
	private evaluationOwner: AbortController | null = null;
	/** Request/loop failures are transient; provider failures derive from messages. */
	private errorValue: { message: string } | null = null;
	/** Dismissing a banner must not authorize an automatic replacement turn. */
	private automaticContinuationBlocked = false;
	/** A completed failure from THIS consume, not the previous attempt's record. */
	private liveFailureId: string | null = null;
	// The single live consume (POST response or reattach stream): a newer
	// consume cancels the older — one reader at a time.
	private consumeAbort: AbortController | null = null;
	/** Retain the latest request across stop(): an opening POST still owns
	 * its refusal after view detachment, but never after a newer request. */
	private latestRequest: AbortController | null = null;
	/** Synchronous ready check for the gate (send/read mount logic). */
	readyRef = true;

	private history?: { base: LhMessage[]; tail: LhMessage[]; messages: LhMessage[] };
	private replayDemos?: { owner: AbortController; ids: readonly string[] };

	constructor(opts: SessionModelOptions) {
		this.chatId = opts.chatId;
		this.createdAt = opts.createdAt;
		this.base = copyImmutableData(opts.initialMessages);
		this.compacting = !!opts.initiallyCompacting;
		this.adoptArchive(opts);
		this.tail = copyImmutableData(this.tail);
		if (pluginQuestionCallsOf(this.base).some(call => call.status === "answerable" || call.status === "unreadable")) { this.reconciliationValue = "syncing"; this.readyRef = false; }
		this.errorValue = opts.initialError === undefined ? null : { message: opts.initialError };
		this.automaticContinuationBlocked = opts.initialError !== undefined;
		// BOUND: the browser's native fetch is a Window method — storing it
		// unbound makes every call throw "Illegal invocation" in the browser
		// (Node's undici doesn't care, so the tests never saw it). Always go
		// through a receiver-preserving wrapper.
		this.fetch = opts.fetch ?? ((...args) => globalThis.fetch(...args));
		this.pollMs = opts.pollMs ?? TURN_POLL_MS;
		this.waitMaxMs = opts.waitMaxMs ?? TURN_WAIT_MAX_MS;
		this.onChange = opts.onChange;
		this.onReattachSettled = opts.onReattachSettled;
	}

	/** Injectable settle hook (the adapter wires its ref). */
	setReattachSettled(fn: () => void): void {
		this.onReattachSettled = fn;
	}

	/** Status/dock updates do not change native history. Immutable message
	 * identities let all historical question readers share the same analysis. */
	private nativeHistory(): LhMessage[] {
		if (this.history?.base === this.base && this.history.tail === this.tail) return this.history.messages;
		const messages = copyImmutableData([...this.base, ...this.tail]);
		this.history = { base: this.base, tail: this.tail, messages };
		return messages;
	}

	getState(selectedModel?: string): SessionState {
		const live =
			this.statusValue === "submitted" || this.statusValue === "streaming"
				? { executions: this.executions, inFlight: true, streamingIds: this.streamingIds }
				: undefined;
		const messages = this.nativeHistory();
		const latest = failedResponseAtEnd(messages);
		// Presentation/compaction markers do not resolve a failure. While
		// trying again, hide the old banner from the first Thinking frame,
		// but show a new completed failure from this consume immediately.
		const providerError =
			latest !== undefined &&
			!this.incompleteUsageIds.has(latest.id) && (!live || latest.id === this.liveFailureId)
				? { message: latest.errorMessage ?? "An error occurred." }
				: null;
		const view = projectView(messages, live, this.importedIds);
		bindStoredReadContents(view, this.base);
		const activeMessage = live && this.streamingMessageId !== null
			? this.tail.findLast(m => m.id === this.streamingMessageId) : undefined;
		return {
			...this.archive,
			archiveResuming: this.resumingHold !== undefined,
			archiveError: this.archiveError,
			refresh: this.refresh,
			verifiedMount: this.verifiedMount,
			refreshTicket: this.refreshTicket,
			compacting: this.compacting,
			messages: view,
			replayDemoIds: this.replayDemos?.owner === this.consumeAbort ? this.replayDemos.ids : [],
			activeMarkdownPartId: activeMarkdownPartId(activeMessage, view),
			nativeMessages: messages,
			canonicalMessages: this.base,
			hasConfirmedConversation: this.base.some(m => m.role === "user" || m.role === "assistant"),
			contextTokens: measuredContextTokens(messages, this.incompleteUsageIds, selectedModel?.startsWith(`${ANTIGRAVITY_PROVIDER}:`)),
			status: this.statusValue,
			evaluating: this.statusValue === "submitted" && this.evaluationOwner !== null && this.evaluationOwner === this.consumeAbort,
			reconciliation: this.reconciliationValue,
			pluginQuestionAvailability: this.pluginQuestionAvailability,
			pluginProblemAvailability: this.pluginProblemAvailability,
			error: this.errorValue ?? providerError,
			steerQueue: this.steerQueueValue,
		};
	}

	get status(): SessionStatus {
		return this.statusValue;
	}

	/** Mutate model state + notify (the hook re-renders). */
	private mutate(fn: () => void): void {
		fn();
		// Streaming SDK partials and POST inputs remain caller-owned. Detach only
		// new data, retaining already immutable settled messages and contracts.
		this.base = copyImmutableData(this.base);
		this.tail = copyImmutableData(this.tail);
		this.onChange?.();
	}

	private setStatus(status: SessionStatus): void {
		if (status === "submitted") { this.liveFailureId = null; this.invalidateCanonicalReads(); }
		this.statusValue = status;
		this.readyRef = status === "ready" && this.reconciliationValue === "ready";
		this.onChange?.();
	}

	private setError(message: string | null): void {
		this.errorValue = message === null ? null : { message };
		if (message !== null) this.automaticContinuationBlocked = true;
		this.onChange?.();
	}

	private invalidateCanonicalReads(): void { this.canonicalEpoch++; }

	/** A notification fences even callbacks already awaiting dictation or a plugin. */
	inputBlocked(ticket = this.refreshTicket): boolean {
		return this.signInRequired || ticket !== this.refreshTicket || !!this.archive.archiveHold || !!this.resumingHold || this.refresh !== "ready" || this.compacting;
	}

	/** Keep the lesson mounted, including editors and any captured submission.
	 * Invalidate pending work, not the POST: its acceptance may be unknown. */
	requireSignIn(): void {
		this.signInRequired = true;
		this.automaticContinuationBlocked = true;
		this.refreshRevision++;
		this.refreshTicket = ++this.canonicalIssued;
		this.invalidateCanonicalReads();
		this.onChange?.();
	}

	/** The account was verified by the shell. Read back this exact chat before
	 * unlocking it. Never replay an answer or start inference on this path. */
	async recoverSignIn(signal: AbortSignal): Promise<boolean> {
		if (!this.signInRequired) return true;
		if (this.statusValue === "submitted" || this.statusValue === "streaming" || this.reconciliationTask || this.resumingHold) return false;
		const connection = this.connectionGeneration;
		const record = await this.readRecord({ signal, adoption: "none", isCurrent: () => this.connectionGeneration === connection }).catch(() => undefined);
		if (!record || signal.aborted || connection !== this.connectionGeneration || record.id !== this.chatId || typeof record.turnInFlight !== "boolean" ||
			(this.createdAt !== undefined && this.createdAt !== record.createdAt)) return false;
		const before = pendingQuestionOf(this.base), after = pendingQuestionOf(record.messages);
		if (before && after && before.key === after.key && (before.messageId !== after.messageId || before.contentIndex !== after.contentIndex ||
			before.tool !== after.tool || !sameDetails(before.input, after.input))) return false;
		const plugin = pendingPluginQuestionOf(this.base), nextPlugin = pendingPluginQuestionOf(record.messages);
		if (plugin && nextPlugin && samePluginQuestionOccurrence(plugin.occurrence, nextPlugin.occurrence) && !sameDetails(plugin, nextPlugin)) return false;
		const problem = activeProblemOf(this.base), nextProblem = activeProblemOf(record.messages);
		if (problem && nextProblem && problem.toolCallId === nextProblem.toolCallId &&
			(!sameDetails(activeProblemOccurrenceOf(this.base), activeProblemOccurrenceOf(record.messages)) || !sameDetails(problem, nextProblem))) return false;
		this.signInRequired = false;
		this.refresh = "ready";
		this.reconciliationValue = "ready";
		this.serverRunning = record.turnInFlight;
		this.compacting = !!record.compacting;
		this.verifiedMount = true;
		this.automaticContinuationBlocked = true;
		if (this.errorValue?.message === SIGN_IN_REQUIRED) this.errorValue = null;
		this.setMessages(record.messages, record.turnError, record.pluginQuestionAvailability, record.pluginProblemAvailability, record);
		this.setStatus("ready");
		return true;
	}

	setCompacting(running: boolean): void {
		this.compactionRevision++;
		this.compacting = running;
		this.onChange?.();
	}

	private continuationTail(): string | undefined {
		const last = this.base.findLast(message => !isNeutralTailMarker(message));
		return last?.role === "toolResult" ? last.id : undefined;
	}

	private adoptArchive({ archiveHold, importedMessageIds, archiveDeliveryPending }: ArchivePresentation): void {
		if (archiveHold?.id !== this.archive.archiveHold?.id) this.archiveError = undefined;
		this.archive = copyImmutableData({ archiveHold, importedMessageIds, archiveDeliveryPending });
		this.importedIds = importedMessageIds?.length ? new Set(importedMessageIds) : undefined;
		// A release observed by another tab is not that tab's permission to
		// wake the old batch. New local answers have new result identities.
		if (archiveHold || archiveDeliveryPending) this.pausedResult = this.continuationTail();
		if (archiveHold && this.resumingHold !== archiveHold.id) this.resumingHold = undefined;
	}

	/** Revalidate on reconnect/import, without discarding live stream state.
	 * A later adopted canonical GET also satisfies this refresh. */
	async refreshRecord(): Promise<SessionRecordSnapshot | undefined> {
		this.refreshRevision++;
		if (this.signInRequired) return;
		if (this.statusValue === "submitted" || this.statusValue === "streaming") return;
		// Resume owns the post-release GET. A racing notification may still
		// adopt newer truth, but cannot invalidate that GET merely by arriving.
		if (this.resumingHold) return this.readRecord().catch(() => undefined);
		const ticket = this.refreshTicket = this.canonicalIssued + 1;
		this.refresh = "reading";
		this.onChange?.();
		try { return await this.readRecord(); }
		catch { return undefined; }
		finally {
			if (ticket === this.refreshTicket && this.refresh === "reading") {
				this.refresh = "failed";
				this.onChange?.();
			}
		}
	}

	/** The SSR seed may predate a write in another window. Never promote a
	 * stale opening into a steer, or send a URL/stashed prompt into an import. */
	openingAllowed(): boolean {
		return this.verifiedMount && !this.inputBlocked() && !this.automaticContinuationBlocked && !this.archive.importedMessageIds && !this.archive.archiveDeliveryPending &&
			!this.serverRunning && this.readyRef && !this.tail.length && !this.base.some(m => m.role === "user" || m.role === "assistant");
	}

	async resumeArchive(holdId: string): Promise<void> {
		if (this.signInRequired || this.archive.archiveHold?.id !== holdId || this.resumingHold || this.compacting || this.refresh !== "ready" ||
			this.statusValue === "submitted" || this.statusValue === "streaming") return;
		const connection = this.connectionGeneration, epoch = this.canonicalEpoch;
		const tail = this.continuationTail();
		this.resumingHold = holdId;
		this.archiveError = undefined;
		this.onChange?.();
		let released = false;
		try {
			const response = await this.fetch(`/api/chats/${encodeURIComponent(this.chatId)}/archive-resume`, {
				method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ holdId }),
			});
			const result = await response.json() as ArchivePresentation & { released: boolean };
			if (connection !== this.connectionGeneration || epoch !== this.canonicalEpoch || this.resumingHold !== holdId) return;
			// The acknowledgement is permission, never transcript authority.
			// record-changed can beat it (including on this very connection).
			const ticket = this.canonicalIssued + 1;
			await this.readRecord();
			if (epoch !== this.canonicalEpoch || this.canonicalAcknowledged < ticket || this.resumingHold !== holdId) return;
			if (!response.ok || this.archive.archiveHold) {
				this.archiveError = "Could not resume. Review the current paused work and try again.";
				return;
			}
			released = result.released === true && !result.archiveDeliveryPending && !result.archiveHold;
		} catch {
			if (connection === this.connectionGeneration && this.resumingHold === holdId) this.archiveError = "Could not confirm the resume. Refresh the session or try again.";
		} finally {
			if (connection === this.connectionGeneration && this.resumingHold === holdId) {
				this.resumingHold = undefined;
				this.onChange?.();
			}
		}
		if (released && tail && tail === this.continuationTail()) await this.continueCurrent(true);
	}

	private releaseImagePost(owner: AbortController | null): void {
		if (owner && this.imagePostOwner === owner) {
			this.imagePostOwner = null;
			// A GET issued during the deferred interval must not land later.
			this.invalidateCanonicalReads();
		}
	}
	private retireImagePreview(owner: AbortController | null): void {
		if (!owner || this.imagePreview?.owner !== owner) return;
		const ids = this.imagePreview.ids;
		this.imagePreview = null;
		this.mutate(() => {
			this.tail = this.tail.filter(message => !ids.has(message.id));
			for (const id of ids) this.unconfirmedAnswers.delete(id);
		});
	}
	private imagePostPending(owner: AbortController, pending: boolean): void {
		if (!pending) { this.releaseImagePost(owner); return; }
		if (this.consumeAbort !== owner || this.latestRequest !== owner) return;
		this.imagePostOwner = owner;
		this.invalidateCanonicalReads();
	}

	/** Shared canonical read/adoption seam. A stale or locally canceled read
	 * returns undefined, never a snapshot callers may adopt independently. */
	async readRecord(options: SessionRecordReadOptions = {}): Promise<SessionRecordSnapshot | undefined> {
		const ticket = ++this.canonicalIssued;
		const epoch = this.canonicalEpoch;
		const compactionRevision = this.compactionRevision;
		const response = await this.fetchView(`/api/chats/${encodeURIComponent(this.chatId)}`, options.signal, options.recoveringDrop === true);
		if (!response.ok) {
			const detail = await sessionFailure(response);
			if (options.tolerateHttpFailure) return undefined;
			throw new Error(detail || "Could not sync the saved session.");
		}
		let text: string;
		try { text = await response.text(); }
		catch (error) { if (options.recoveringDrop && !options.signal?.aborted) throw new StreamReadError(error); throw error; }
		const record = JSON.parse(text) as SessionRecordSnapshot;
		if (!Array.isArray(record.messages)) throw new Error("Could not sync the saved session.");
		if (epoch !== this.canonicalEpoch || ticket < this.refreshTicket || ticket < this.canonicalAcknowledged || options.signal?.aborted || options.isCurrent?.() === false) return undefined;
		if (this.signInRequired && options.adoption !== "none") return undefined;
		const mode = options.adoption ?? "replace";
		// Returning undefined also prevents callers from certifying a deferred
		// append/replace as applied canonical authority. No stale snapshot is queued.
		if (mode !== "none" && this.imagePostOwner) return undefined;
		if ((mode === "replace" || mode === "replay") && !options.allowInFlight && (this.statusValue === "submitted" || this.statusValue === "streaming")) return undefined;
		if (mode === "append") {
			if (this.appendMessages(record.messages, record.pluginQuestionAvailability, true, record.pluginProblemAvailability, record) !== "full") return undefined;
			this.canonicalAcknowledged = Math.max(this.canonicalAcknowledged, ticket);
		} else if (mode === "replace" || mode === "replay") {
			this.canonicalAcknowledged = Math.max(this.canonicalAcknowledged, ticket);
			this.refresh = "ready";
			this.verifiedMount = true;
			// A cached page can carry an already-resolved plugin question. Its
			// initial sync gate ends here even if no editor remains to reconcile.
			if (!this.reconciliationTask && this.reconciliationValue === "syncing") {
				this.reconciliationValue = "ready";
				this.readyRef = this.statusValue === "ready";
			}
			this.serverRunning = record.turnInFlight === true;
			if (compactionRevision === this.compactionRevision && record.compacting !== undefined) this.compacting = record.compacting;
			this.replaceMessages(record.messages, record.turnError, record.pluginQuestionAvailability, record.pluginProblemAvailability, record, mode === "replay");
		}
		return record;
	}

	/** Usage-only read. Observe canonical ordering without adopting a record or
	 * letting a stats response invalidate a pending transcript read. */
	async readStats(signal?: AbortSignal): Promise<SessionStatsSnapshot | undefined> {
		const ticket = ++this.canonicalIssued;
		const epoch = this.canonicalEpoch;
		const response = await this.fetch(`/api/chats/${encodeURIComponent(this.chatId)}?view=stats`, { signal });
		if (!response.ok) throw new Error("Could not refresh session stats.");
		const stats = await response.json() as SessionStatsSnapshot;
		if (signal?.aborted || epoch !== this.canonicalEpoch || ticket < this.canonicalAcknowledged) return undefined;
		return stats;
	}

	/** Read-only canonical adoption: never sends a replacement teacher turn. */
	async reconcile(): Promise<boolean> {
		if (this.signInRequired) return false;
		if (this.reconciliationTask && this.reconciliationOwner === this.consumeAbort && this.reconciliationConnectionGeneration === this.connectionGeneration) return this.reconciliationTask;
		this.reconciliationValue = "syncing";
		this.readyRef = false;
		this.onChange?.();
		const owner = this.consumeAbort;
		const connection = this.connectionGeneration;
		const isCurrent = () => this.consumeAbort === owner && this.connectionGeneration === connection;
		const epoch = this.canonicalEpoch;
		const requiredTicket = this.canonicalIssued + 1;
		this.reconciliationOwner = owner;
		this.reconciliationConnectionGeneration = connection;
		let task!: Promise<boolean>;
		task = (async () => {
			try {
				const record = await this.readRecord({ allowInFlight: true, isCurrent });
				if (!isCurrent()) return false;
				if (this.canonicalEpoch !== epoch) throw new Error("Canonical read was invalidated.");
				// A newer successfully adopted GET is authority too; a merely
				// issued/pending read cannot suppress this terminal response.
				if (!record && this.canonicalAcknowledged < requiredTicket) throw new Error("Canonical read was superseded.");
				this.reconciliationValue = "ready";
				this.readyRef = this.statusValue === "ready";
				return true;
			} catch {
				if (!isCurrent()) return false;
				if (this.canonicalEpoch === epoch && this.canonicalAcknowledged >= requiredTicket) {
					this.reconciliationValue = "ready";
					this.readyRef = this.statusValue === "ready";
					return true;
				}
				this.reconciliationValue = "failed";
				this.readyRef = false;
				return false;
			} finally {
				if (this.reconciliationTask === task) this.reconciliationTask = null;
				if (isCurrent()) this.onChange?.();
			}
		})();
		this.reconciliationTask = task;
		return task;
	}

	pluginProblemDraft(snapshot: PluginProblemSnapshot): PluginProblemDraft {
		let draft = this.pluginProblemDrafts.get(snapshot.problemId);
		if (!draft) { draft = { submission: { status: "empty" }, thinking: "" }; this.pluginProblemDrafts.set(snapshot.problemId, draft); }
		return draft;
	}

	pluginQuestionDraft(snapshot: PluginQuestionSnapshot): PluginQuestionDraft {
		const key = pluginQuestionOccurrenceKey(snapshot.occurrence);
		let draft = this.pluginQuestionDrafts.get(key);
		if (!draft) { draft = { answer: { status: "empty" }, thinking: "", readingThinking: "" }; this.pluginQuestionDrafts.set(key, draft); }
		return draft;
	}

	async dismissPluginQuestion(occurrence: PluginQuestionOccurrence, questionId?: string): Promise<void> {
		if (!this.readyRef || this.inputBlocked()) return;
		const current = pluginQuestionCallsOf(this.base).find(call => (call.status === "answerable" || call.status === "unreadable") && samePluginQuestionOccurrence(call.occurrence, occurrence));
		if (!current || (current.snapshot ? current.snapshot.questionId !== questionId : current.annotation.status !== "unreadable" || (questionId !== undefined && (current.annotation.binding?.questionId ?? current.annotation.identity?.questionId) !== questionId))) return;
		this.setStatus("submitted");
		try {
			const response = await this.fetch(`/api/chats/${encodeURIComponent(this.chatId)}/dismiss`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: { type: "dismiss-plugin-question", occurrence, ...(questionId ? { questionId } : {}) } }) });
			if (response.status === 412) { await this.reconcile(); return; }
			if (!response.ok) throw new Error("The dismissal failed.");
			await response.text();
			this.invalidateCanonicalReads();
			await this.reconcile();
		} catch (error) { this.setError((error as Error).message); }
		finally { this.setStatus("ready"); }
	}

	/** The 409 identity-retry fetch (the Wave B contract): the event was
	 *  never persisted (write-ahead happens only on acceptance), so the
	 *  retry waits out the running turn and re-POSTs the SAME body. Never
	 *  retry grading, continuation, or a request from before a refresh:
	 *  their target may no longer be current. */
	async postInputEvent(input: ChatInput, signal?: AbortSignal, onPostPending?: (pending: boolean) => void): Promise<Response> {
		if (this.inputBlocked()) return new Response(null, { status: 412 });
		const revision = this.refreshRevision;
		const body = JSON.stringify({ chatId: this.chatId, input });
		const init: RequestInit = {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body,
			signal,
		};
		const post = async () => {
			onPostPending?.(true);
			try { return await this.fetch("/api/chat", init); }
			finally { onPostPending?.(false); }
		};
		let response = await post();
		if (input.type === "plugin-question-answer" || input.type === "plugin-problem-submission" || input.type === "continue") return response;
		let waited = 0;
		while (response.status === 409) {
			await response.body?.cancel().catch(() => {});
			if (revision !== this.refreshRevision || signal?.aborted || waited >= this.waitMaxMs) return response;
			await delay(this.pollMs, signal);
			waited += this.pollMs;
			if (signal?.aborted || revision !== this.refreshRevision) return response;
			const running = await turnInFlight(this);
			if (running instanceof Response) return running;
			if (running !== false) continue;
			if (revision !== this.refreshRevision || this.inputBlocked()) return response;
			response = await post(); // may 409 again → loop
		}
		return response;
	}

	/**
	 * ONE event application for both the POST stream and the reattach
	 * replay (pi's events carry the FULL partial message — a view REPLACES,
	 * never assembles deltas). Returns whether the event did VIEW WORK:
	 * the consume flips submitted→streaming on the first ACTED event, not
	 * the first wire byte — agent_start/turn_start release nothing, so
	 * the Thinking… placeholder (gated on submitted) covers the whole
	 * provider-connect gap (owner, optimistic round 3, 2026-10-02).
	 */
	applyWireEvent(event: Record<string, unknown>): boolean {
		if (event.type === "error") {
			// Loop-level failure (agent.continue threw outside the stream) —
			// raw text (owner ruling, Wave D): the banner shows exactly this.
			this.setError(String(event.errorText ?? "An error occurred."));
			return false;
		}
		const agent = event as unknown as AgentEvent;
		switch (agent.type) {
			case "agent_start":
				// Positive evidence of a new/replayed server-owned turn. Any
				// later failure in that replay blocks continuation again.
				this.automaticContinuationBlocked = false;
				if (this.errorValue !== null) this.setError(null);
				return false;
			case "message_start":
			case "message_update":
			case "message_end": {
				const message = agent.message as LhMessage & {
					role?: string;
					id?: string;
				};
				if ((message as { role?: string }).role !== "assistant") {
					// Wave C: markers injected mid-run (pi's follow-up delivery)
					// arrive as custom-role message_start/message_end events -
					// UPSERT by id (markers always carry steer_<id> ids; id-less
					// non-assistant events never occur - injected messages emit
					// start+end only, no streaming partials). Without this the
					// live stream dropped the marker until the settle sync.
					const mid = message.id;
					if (mid === undefined) return false;
					// Adoption/refetch may already carry this durable message before
					// its start/end is replayed. The record owns that identity;
					// adding it to the tail would duplicate it until the next sync.
					if (this.base.some((m) => m.id === mid)) return false;
					this.mutate(() => {
						const idx = this.tail.findIndex((m) => m.id === mid);
						const update = copyImmutableData(message);
						if (idx !== -1 && agent.type === "message_end") continueTranscriptSource(this.tail[idx]!, update);
						this.tail = idx === -1 ? [...this.tail, update] : this.tail.with(idx, update);
					});
					return true;
				}
				// pi streams AssistantMessages with NO id — the id exists only
				// once the server's persistTurn stamps the record (the live
				// streaming bug, 2026-09-26: minting a fresh id per event made
				// every message_update APPEND a full copy — a divider + thinking
				// block per chunk, cleaned up only by the settle sync). The
				// in-flight message is tracked by SLOT instead: message_start
				// mints and remembers the id; updates and the end REPLACE that
				// same tail entry. Exactly one assistant message streams at a
				// time (pi's strict start → updates → end ordering per step; the
				// reattach replay replays the same sequence), so the slot is
				// unambiguous. An explicit message.id (if one ever appears on
				// the wire) still wins.
				const id = message.id ?? this.streamingMessageId ?? localId();
				const withId = copyImmutableData({ ...message, id } as LhMessage);
				if (agent.type === "message_end") {
					this.incompleteUsageIds.delete(id);
					if (message.role === "assistant" && message.stopReason === "error") {
						this.liveFailureId = id;
						// A newer provider failure replaces an earlier connection/loop
						// error, just as the live message_end did before restoration.
						this.errorValue = null;
					}
				} else this.incompleteUsageIds.add(id);
				// Set the active slot before notifying the view, including at the
				// message_end boundary (the application turn may still be running).
				if (agent.type === "message_end") this.streamingMessageId = null;
				if (agent.type === "message_start") {
					this.streamingMessageId = id;
					this.streamingIds.add(id);
					this.mutate(() => {
						this.tail = [...this.tail, withId];
					});
				} else {
					this.mutate(() => {
						const idx = this.tail.findIndex((m) => m.id === id);
						if (idx !== -1 && (message.id === undefined || this.tail.findLastIndex(m => m.id === id) === idx)) continueTranscriptSource(this.tail[idx]!, withId);
						this.tail = idx === -1 ? [...this.tail, withId] : this.tail.with(idx, withId);
					});
				}
				return true; // a message event is view work, even empty content
			}
			case "tool_execution_end": {
				// The execution layer: clean question placeholders are IGNORED
				// downstream (view.ts fork 2); errors keep their validation text.
				const result = agent.result as
					| Pick<ToolResultMessage, "content" | "details">
					| null;
				const text = result?.content?.find((c) => c.type === "text")?.text ?? "The tool call failed.";
				this.mutate(() => {
					this.executions = new Map(this.executions).set(agent.toolCallId, {
						isError: agent.isError,
						output: result?.details,
						errorText: text,
						...(result ? { result: { content: result.content, details: result.details, isError: agent.isError } } : {}),
					});
				});
				return true; // the execution layer updated the tool part's card
			}
			case "turn_end": {
				// The results batch: append as native messages (client-stamped
				// ids — the settle sync lands the server canon).
				this.mutate(() => {
					this.tail = [
						...this.tail,
						...(agent.toolResults as ToolResultMessage[]).map(
							(r) => ({ ...r, id: localId() }) as unknown as LhMessage,
						),
					];
				});
				return true;
			}
			default:
				return false; // agent_start/turn_start/tool_execution_start|update: no view work
		}
	}

	/** Consume one SSE body to its [DONE] terminal. The turn-settled
	 *  terminal (stream-route only) fires the settle hook and ends. */
	async consumeStream(res: Response, controller = this.consumeAbort, allowRecovery = true): Promise<void> {
		if (!res.body) throw new Error("The turn stream body is empty.");
		const reader = res.body.getReader();
		let sawEvent = false;
		let sawDone = false;
		try {
			const events = sseEvents(reader);
			for (;;) {
				let next: IteratorResult<Record<string, unknown>, boolean>;
				try { next = await events.next(); }
				catch (err) {
					if (err instanceof StreamReadError) break;
					throw err;
				}
				if (this.consumeAbort !== controller) return;
				if (next.done) { sawDone = next.value; break; }
				const event = next.value;
				if (event.type === "turn-settled") {
					// The raced-settle terminal: no turn to attach to — the
					// record is current; the settle hook refetches.
					sawDone = true;
					return;
				}
				const acted = this.applyWireEvent(event);
				if (!sawEvent && acted) {
					sawEvent = true;
					if (this.statusValue !== "error") this.setStatus("streaming");
				}
			}
		} finally {
			await reader.cancel().catch(() => {});
			reader.releaseLock();
			// A cancelled consume may finish after its replacement has entered
			// Thinking. Only the current owner can settle shared state.
			if (this.consumeAbort === controller) {
				this.streamingMessageId = null;
				this.streamingIds = new Set();
				this.executions = new Map();
				if (sawDone) {
					// Do not expose live annotations as canonical editor authority.
					await this.reconcile();
					if (this.consumeAbort === controller) {
						const retiredReplay = this.replayDemos !== undefined;
						this.replayDemos = undefined;
						if (this.statusValue !== "error") this.setStatus("ready");
						else if (retiredReplay) this.onChange?.();
						if (this.reconciliationValue === "ready") this.onReattachSettled?.();
					}
				}
			}
		}
		if (this.consumeAbort !== controller || sawDone) return;
		if (!allowRecovery) throw new StreamReadError(new Error(STREAM_DROPPED));
		// One read-only recovery: refresh the canonical base, then replay the
		// SAME server-owned turn. Never resend the learner's input.
		await this.resumeStream(true, false);
	}

	private async fetchView(url: string, signal: AbortSignal | undefined, recoveringDrop: boolean): Promise<Response> {
		try {
			const res = await this.fetch(url, { signal });
			if (recoveringDrop && !res.ok) throw new Error((await sessionFailure(res)) || STREAM_DROPPED);
			return res;
		} catch (err) {
			if (recoveringDrop && !signal?.aborted) throw new StreamReadError(err);
			throw err;
		}
	}

	private resetTailForReplay(): void {
		const owner = this.consumeAbort;
		const candidates = this.tail.filter(isPlayableDemoSteer);
		const saved = candidates.length ? new Set(this.base.map(message => message.id)) : undefined;
		const ids = candidates.filter(message => !saved?.has(message.id)).map(message => message.id);
		this.replayDemos = owner && ids.length ? { owner, ids } : undefined;
		this.incompleteUsageIds.clear();
		this.tail = [];
		this.streamingMessageId = null;
	}

	/**
	 * Reattach (the wake/handoff/mount path): a server-side turn with no
	 * live view of ours. ATTACH-FIRST (owner, reattach round 2026-10-02):
	 * a fresh-mount reattach passes refetchRecordFirst=false — the page
	 * render just read the record, so the blocking record round-trip only
	 * added handshake latency before the instant replay; the running
	 * turn's partial lives solely in the server event log, and the replay
	 * rebuilds it regardless of the refetch. Mid-session callers (the
	 * handoff watch) keep the default: their base may trail the record,
	 * and the refetch absorbs it (write-ahead adoption) before the replay
	 * lands on top. The stream then replays the turn from its first event
	 * through the SAME consume path.
	 */
	async resumeStream(refetchRecordFirst = true, allowRecovery = true): Promise<void> {
		// External reattachment supersedes unresolved POST preview ownership.
		// Normal post-ack reattach keeps its preview until the atomic record swap.
		this.retireImagePreview(this.imagePostOwner);
		this.releaseImagePost(this.imagePostOwner);
		this.consumeAbort?.abort();
		const controller = new AbortController();
		this.consumeAbort = controller;
		this.latestRequest = controller;
		this.replayDemos = undefined;
		// REPLAY ONTO A CLEAN SLATE (owner, optimistic round 3, 2026-10-02):
		// the reattach stream replays the turn from its FIRST event — an
		// aborted earlier attempt (React StrictMode's simulated remount)
		// must not leave partials the replay would DOUBLE onto. The old
		// record refetch provided this reset accidentally; attach-first
		// made it explicit.
		//
		// THE FLICKER FIX (owner, 2026-10-10 — connection-diet B follow-up):
		// on the REFETCH path the clear must NOT precede the fetch — send()
		// just landed the optimistic answer/note cards in the tail, and any
		// refetch latency (dev-compile stalls measured at 1.7s) re-showed
		// the answered-away question for the whole window: card vanished,
		// dock returned, both snapped back only when the record landed.
		// The refetch block below swaps base+tail ATOMICALLY when the record
		// arrives (and clears on failure — the clean-slate guard holds on
		// every path that actually replays onto a stale tail).
		if (!refetchRecordFirst) this.mutate(() => this.resetTailForReplay());
		this.setStatus("submitted");
		try {
			if (refetchRecordFirst) {
				const record = await this.readRecord({ adoption: "replay", signal: controller.signal, allowInFlight: true, recoveringDrop: !allowRecovery, tolerateHttpFailure: true, isCurrent: () => this.consumeAbort === controller });
				if (this.consumeAbort !== controller) return;
				// The record did not land — restore the clean-slate guard before
				// the replay (no atomic swap is coming).
				if (!record) this.mutate(() => this.resetTailForReplay());
			}
			const res = await this.fetchView(`/api/chats/${encodeURIComponent(this.chatId)}/stream`, controller.signal, !allowRecovery);
			if (this.consumeAbort !== controller) return;
			if (!res.ok) throw new Error((await sessionFailure(res)) || "Failed to attach to the running turn.");
			await this.consumeStream(res, controller, allowRecovery);
		} catch (err) {
			if (this.consumeAbort !== controller || controller.signal.aborted) return; // intentionally cancelled
			this.retireImagePreview(this.imagePreview?.owner ?? null);
			// A failed record read can leave the optimistic answer in the tail.
			// Restore its Submit affordance; the next attempt reconciles first.
			this.mutate(() => {
				this.replayDemos = undefined;
				this.tail = this.tail.filter(m => !this.unconfirmedAnswers.has(m.id));
				this.unconfirmedAnswers.clear();
			});
			this.setError(!allowRecovery && err instanceof StreamReadError ? STREAM_DROPPED : (err as Error).message);
			this.setStatus("error");
		}
	}

	/**
	 * SEND: one explicit input event. Optimistic appends first (the instant
	 * answer/note UX — the server's write-ahead persists the canon), then
	 * POST + consume. Ready-gated: one turn per client at a time (the
	 * server's 409 + identity retry covers the wake-race window).
	 */
	async send(input: ChatInput, onAccepted?: () => void, questionKey?: string, onDeliverySettled?: () => void, onPreview?: () => void): Promise<boolean> {
		return this.sendInput(input, false, onAccepted, questionKey, onDeliverySettled, onPreview);
	}

	private async sendInput(input: ChatInput, releasedHere: boolean, onAccepted?: () => void, questionKey?: string, onDeliverySettled?: () => void, onPreview?: () => void): Promise<boolean> {
		let deliverySettled = false;
		const settleDelivery = () => { if (!deliverySettled) { deliverySettled = true; onDeliverySettled?.(); } };
		const refused = () => { settleDelivery(); return false; };
		const recovering = this.statusValue === "error";
		if (this.inputBlocked() || this.reconciliationValue !== "ready" || (!this.readyRef && !recovering)) return refused();
		if (input.type === "continue") {
			const tail = this.continuationTail();
			if (this.serverRunning || this.archive.archiveDeliveryPending ||
				(!releasedHere && tail && (this.pausedResult === tail || this.importedIds?.has(tail)))) return refused();
			this.pausedResult = tail;
		}
		const pluginPending = pendingPluginQuestionOf(this.base);
		if (!pluginPending && pluginQuestionCallsOf(this.base).some(call => call.status === "unreadable")) return refused();
		if (pluginPending) {
			if (this.importedIds?.has(pluginPending.occurrence.messageId)) return refused();
			if (this.pluginQuestionAvailability?.questionId !== pluginPending.questionId || this.pluginQuestionAvailability.status !== "available") return refused();
			if (input.type !== "plugin-question-answer" || input.questionId !== pluginPending.questionId || !samePluginQuestionOccurrence(input.occurrence, pluginPending.occurrence)) return refused();
		} else if (input.type === "plugin-question-answer") return refused();
		if (input.type === "plugin-problem-submission") {
			const active = activeProblemOf(this.base)?.pluginProblem, occurrence = activeProblemOccurrenceOf(this.base);
			if (!active || active.problemId !== input.problemId || !occurrence || !samePluginQuestionOccurrence(occurrence, input.occurrence) ||
				(this.importedIds && importedPluginProblem(this.base, occurrence, this.importedIds)) ||
				this.pluginProblemAvailability?.problemId !== active.problemId || this.pluginProblemAvailability.status !== "available") return refused();
		}
		if (input.type === "thinking" && activeProblemOf(this.base)?.pluginProblem) return refused();
		const subject = input.type === "answer" ? pendingQuestionOf(this.nativeHistory()) : null;
		// A render-scoped answer must not move to another occurrence sharing
		// its id. This identity is local only; the server's wire is unchanged.
		if (input.type === "answer" && questionKey !== undefined &&
			(subject?.key !== questionKey || subject.toolCallId !== input.toolCallId)) return refused();
		const expectedKey = questionKey ?? (input.type === "answer" && subject?.toolCallId === input.toolCallId ? subject.key : undefined);
		const imageBearing = input.type === "text" || input.type === "thinking" ? !!input.images?.length
			: input.type === "answer" ? Object.values(input.answer.images ?? {}).some(images => images?.length)
				: (input.type === "plugin-question-answer" || input.type === "plugin-problem-submission") && Object.values(input.images ?? {}).some(images => images?.length);
		this.retireImagePreview(this.imagePreview?.owner ?? null);
		this.releaseImagePost(this.imagePostOwner);
		this.consumeAbort?.abort();
		const controller = new AbortController();
		this.consumeAbort = controller;
		this.latestRequest = controller;
		this.evaluationOwner = (input.type === "plugin-question-answer" && pluginPending?.requiresGrading) ||
			(input.type === "plugin-problem-submission" && activeProblemOf(this.base)?.pluginProblem?.requiresProcessing) ? controller : null;
		this.setError(null);
		this.setStatus("submitted");
		if (recovering && input.type === "answer") {
			try {
				const record = await this.readRecord({ signal: controller.signal, allowInFlight: true, isCurrent: () => this.consumeAbort === controller });
				if (this.consumeAbort !== controller) return refused();
				if (!record) { this.setStatus("error"); return refused(); }
				if (this.inputBlocked()) { this.setStatus("ready"); return refused(); }
				// No verified record/liveness: retain the draft and never guess
				// whether a lost acknowledgement meant the input was accepted.
				if (!Array.isArray(record.messages) || typeof record.turnInFlight !== "boolean") throw new Error("An error occurred.");
				if (record.turnInFlight) {
					settleDelivery();
					await this.resumeStream(false);
					return false;
				}
				const current = pendingQuestionOf(record.messages);
				if (current?.toolCallId !== input.toolCallId || (expectedKey !== undefined && current.key !== expectedKey)) {
					// The call already resolved, or no longer owns the dock. Adopt
					// truth, never POST that answer a second time.
					this.setStatus("ready");
					return refused();
				}
			} catch (err) {
				if (this.consumeAbort !== controller || controller.signal.aborted) return refused();
				this.setError((err as Error).message);
				this.setStatus("error");
				return refused();
			}
		}
		if (input.type !== "continue") this.automaticContinuationBlocked = false;
		// The optimistic appends — exactly the messages the server's
		// write-ahead will persist (inputAppends), with LOCAL ids so
		// adoption can tell them from the record's absorbed copies.
		const optimistic: LhMessage[] = [];
		try {
			if (input.type === "text") optimistic.push({ ...newUserMessage(input.text, input.images), id: localId() });
			else if (input.type === "thinking") {
				// The practice submissions (2026-10-04): the marker lands
				// optimistically — the card renders from its details the
				// moment the button fires.
				optimistic.push({ ...newThinkingMessage(input.problemCallId, input.text, input.images), id: localId() });
			} else if (input.type === "next") {
				// The move-on signal (owner round 16): the NEXT PROBLEM line
				// renders the instant the chip/Enter fires.
				optimistic.push({ ...newNextMessage(), id: localId() });
			} else if (input.type === "answer") {
				const tool = pendingCallTool(this.nativeHistory(), input.toolCallId) ?? "quiz";
				const result = { ...newAnswerResult(input.toolCallId, tool, input.answer), id: localId() };
				optimistic.push(result);
				this.unconfirmedAnswers.set(result.id, expectedKey ?? input.toolCallId);
			}
		} catch (err) {
			// Status is already "submitted": a throw here (nothing was POSTed)
			// must surface, not leave the view thinking forever.
			if (this.consumeAbort !== controller) return refused();
			this.setError((err as Error).message);
			this.setStatus("error");
			return refused();
		}
		if (optimistic.length > 0) this.mutate(() => {
			this.tail = [...this.tail, ...optimistic];
		});
		if (imageBearing) this.imagePreview = { owner: controller, ids: new Set(optimistic.map(message => message.id)) };
		let accepted = false;
		try {
			// The native draft and its optimistic row commit together. This is
			// only a presentation event; acceptance still belongs to the POST.
			if (optimistic.length > 0) onPreview?.();
			// SUBMITS ARE NOT ABORTABLE BY VIEW TEARDOWN (owner, 2026-10-10 —
			// the dead-session-start postmortem): the POST must NOT ride
			// consumeAbort. Diet A's abort-on-unmount (session.ts's stop())
			// fires on React StrictMode's simulated remount in dev — it killed
			// the ?prompt first send ~8ms in (POST aborted, never retried:
			// the page's sentInitial guard had already flipped), leaving the
			// session dead until a second message, which then persisted
			// WITHOUT the first — the optimistic tail rode a record that never
			// contained it. Usually the POST is a short Diet B ack. A graded
			// plugin answer instead awaits grading and save (accepted connection
			// contention), but still must not inherit view teardown. The
			// STREAM consume stays on the controller — releasing that held
			// connection is Diet A's whole job.
			let res: Response;
			try {
				res = await this.postInputEvent(input, undefined, imageBearing ? pending => this.imagePostPending(controller, pending) : undefined);
			} finally {
				// The response follows optional processing and save. A detached or
				// superseded request must never clear its successor's label.
				if (this.evaluationOwner === controller) this.mutate(() => { this.evaluationOwner = null; });
			}
			if (res.status === 409) {
				settleDelivery();
				throw new Error("A turn is already running — try again in a moment.");
			}
			if (!res.ok) {
				settleDelivery();
				// Keep model/key refusal envelopes verbatim: the page's refusal
				// flow parses them. Retry's 400s are ordinary user-facing
				// guidance, so show their error text without JSON syntax.
				let message = (await sessionFailure(res)) || `The send failed (${res.status}).`;
				if (res.status === 412 && this.consumeAbort === controller) {
					let refusal: { code?: string } | null = null;
					try { refusal = JSON.parse(message); } catch { /* Keep the original refusal. */ }
					if (refusal?.code === "archive_held") {
						// A stale tab lost the import race. Keep drafts, drop only
						// this refused preview and re-read without replaying input.
						const ids = new Set(optimistic.map(m => m.id));
						this.mutate(() => {
							this.tail = this.tail.filter(m => !ids.has(m.id));
							for (const id of ids) this.unconfirmedAnswers.delete(id);
						});
						this.setStatus("ready");
						await this.refreshRecord();
						return false;
					}
				}
				if ((input.type === "retry" || input.type === "retry-question") && res.status === 400) {
					try {
						const refusal = JSON.parse(message) as { error?: unknown } | null;
						if (typeof refusal?.error === "string" && refusal.error.length > 0) message = refusal.error;
					} catch { /* Non-envelope failures keep their original text. */ }
				}
				throw new Error(message);
			}
			accepted = true;
			// Acceptance fences reads belonging to THIS action, but a delayed
			// detached POST cannot invalidate a replacement stream's terminal GET.
			if (this.latestRequest === controller) this.invalidateCanonicalReads();
			// Opening-message handover ends at acceptance, not stream completion.
			onAccepted?.();
			settleDelivery();
			// CONNECTION DIET B (owner, 2026-10-10 — parallel-session freeze
			// postmortem): the POST acknowledges and closes; there is no stream
			// on this response to consume. Attach through the SAME reattach wire
			// a returning visitor uses (refetch-first: the record refetch absorbs
			// the server's write-ahead copy of our optimistic messages, then the
			// replay lands on top). One live view connection per page, always —
			// the browser's 6-per-origin pool is the scarce resource.
			await res.text().catch(() => {}); // drain the tiny ack; release the socket
			// A stop() or a newer send/consume won while the ack was in
			// flight: the turn is live server-side either way — do not attach
			// a stream from a view that is gone or superseded.
			if (this.consumeAbort !== controller) return true;
			await this.resumeStream(true);
			return true;
		} catch (err) {
			settleDelivery();
			if (imageBearing && !accepted) this.retireImagePreview(controller);
			const failedOpening = input.type === "text" && onAccepted !== undefined && !accepted;
			if (failedOpening) {
				// The POST outlives stop(), including StrictMode's cleanup. Remove
				// only its own failed optimistic bubble even if a newer request
				// won; never touch canonical messages or another attempt's tail.
				const ids = new Set(optimistic.map(m => m.id));
				this.mutate(() => { this.tail = this.tail.filter(m => !ids.has(m.id)); });
			}
			const detachedOpening = failedOpening && this.consumeAbort === null && this.latestRequest === controller;
			if ((this.consumeAbort !== controller || controller.signal.aborted) && !detachedOpening) return accepted;
			// A detached opening refusal must still reach the replayed mount's
			// existing setup recovery. A newer send/reattach ALWAYS owns errors
			// and status instead, even if that request has since been stopped.
			// Ordinary text and answer teardown behavior stays unchanged.
			if (input.type === "answer") {
				const ids = new Set(optimistic.map(m => m.id));
				this.mutate(() => {
					this.tail = this.tail.filter(m => !ids.has(m.id));
					for (const id of ids) this.unconfirmedAnswers.delete(id);
				});
			}
			this.setError((err as Error).message);
			this.setStatus("error");
			if (imageBearing && !accepted && this.latestRequest === controller) {
				// Refusal and lost acknowledgment both reconcile read-only. Canonical
				// truth is not an acceptance notification and never clears drafts.
				await this.readRecord({ allowInFlight: true, isCurrent: () => this.latestRequest === controller && (this.consumeAbort === controller || detachedOpening) }).catch(() => {});
			}
			// true means we observed this POST's acknowledgment. false does
			// NOT prove non-delivery: a network failure may hide acceptance.
			// Opening-message callers restore a draft, never automatically retry.
			return accepted;
		}
	}

	/**
	 *  STEER (composer steering, owner arc 2026-10-03): the learner's
	 *  mid-turn message for the RUNNING turn. NOT a turn — no optimistic
	 *  transcript card, no status flip: the message joins the queued
	 *  indicator (the quiet line above the composer) and POSTs to the
	 *  steer route, which hands it to the live agent's steering queue.
	 *  When pi drains it at the next response boundary, the verbatim
	 *  message events upsert the real card (the client-minted id is the
	 *  key) and the indicator's fold drops the line. A 409 means the turn
	 *  settled mid-send (the race): fall back to the plain text send —
	 *  the entry is dropped and send() pushes its own optimistic card.
	 */
	async steer(text: string, images?: import("../src/core/plugin-submissions.ts").PluginSubmissionContent["images"], onAccepted?: () => void, onDeliverySettled?: () => void, onPreview?: () => void): Promise<boolean> {
		let deliverySettled = false;
		const settleDelivery = () => { if (!deliverySettled) { deliverySettled = true; onDeliverySettled?.(); } };
		const t = text.trim();
		const revision = this.refreshRevision;
		if (this.inputBlocked() || (!t && !images?.length)) { settleDelivery(); return false; }
		this.invalidateCanonicalReads();
		const id = `steer_${localId()}`;
		this.steerQueueValue = [...this.steerQueueValue, { id, text: t }];
		this.onChange?.();
		const dropSteer = () => {
			this.steerQueueValue = this.steerQueueValue.filter((s) => s.id !== id);
			this.onChange?.();
		};
		try {
			const res = await this.fetch(`/api/chats/${this.chatId}/steer`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ input: { type: "steer", id, text: t, ...(images?.length ? { images } : {}) } }),
			});
			if (res.ok) { this.invalidateCanonicalReads(); onAccepted?.(); settleDelivery(); await res.text().catch(() => {}); return true; } // parked or delivered — the stream lands the card
			if (res.status === 409) {
				dropSteer();
				if (revision !== this.refreshRevision) { settleDelivery(); return false; }
				return await this.send({ type: "text", text: t, ...(images?.length ? { images: images.map(image => ({ ...image })) } : {}) }, onAccepted, undefined, settleDelivery, onPreview); // reuse the prepared payload
			}
			dropSteer();
			settleDelivery();
			if (res.status === 412) { await this.refreshRecord(); return false; }
			this.setError((await sessionFailure(res)) || `The steer failed (${res.status}).`);
		} catch (err) {
			dropSteer(); settleDelivery();
			this.setError((err as Error).message);
		}
		return false;
	}

	/** The answer path (the dock): the answer IS the question call's tool
	 *  result (fork 1), riding as its input event. */
	submitAnswer(tool: string, toolCallId: string, output: QuestionAnswerData, questionKey?: string): Promise<void> {
		void tool;
		return this.send({ type: "answer", toolCallId, answer: output }, undefined, questionKey).then(() => undefined);
	}

	/** The dismissal path (owner design 2026-10-03, "A2"): the skipped
	 * toolResult lands optimistically, then the SILENT route persists it
	 * — no turn, no stream, nothing wakes. The session pauses at the
	 * user's choice; the next plain send is the wake. On failure the
	 * durable record wins: the error surfaces, the record-changed sync
	 * (or any later refetch) replaces the optimistic append with truth. */
	async dismissQuestion(toolCallId: string, answer: QuestionAnswerData, questionKey?: string): Promise<void> {
		if (this.inputBlocked() || !this.readyRef || pluginQuestionCallsOf(this.base).some(call => call.status === "answerable" || call.status === "unreadable")) return;
		const subject = pendingQuestionOf(this.nativeHistory());
		if (questionKey !== undefined && (subject?.key !== questionKey || subject.toolCallId !== toolCallId)) return;
		const tool = pendingCallTool(this.nativeHistory(), toolCallId) ?? "quiz";
		this.invalidateCanonicalReads();
		this.mutate(() => {
			this.tail = [...this.tail, { ...newAnswerResult(toolCallId, tool, answer), id: localId() }];
		});
		try {
			const res = await this.fetch(`/api/chats/${this.chatId}/dismiss`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ input: { type: "dismiss", toolCallId, answer } }),
			});
			if (res.status === 412) { await this.refreshRecord(); return; }
			if (!res.ok) throw new Error(`The dismissal failed (${res.status}).`);
			this.invalidateCanonicalReads();
		} catch (err) {
			this.setError((err as Error).message);
		}
	}

	/** The problem discard (practice sessions, owner 2026-10-04): the
	 *  ask-style dismissal — the UI-only marker lands optimistically, then
	 *  the SILENT route persists it (no turn, no wake). The composer
	 *  returns; the conclude synthesis rides the user's next input. */
	async dismissProblem(problemCallId: string): Promise<void> {
		if (this.inputBlocked() || !this.readyRef) return;
		this.invalidateCanonicalReads();
		this.mutate(() => {
			this.tail = [...this.tail, { ...newProblemDismissedMarker(problemCallId), id: localId() }];
		});
		try {
			const res = await this.fetch(`/api/chats/${this.chatId}/dismiss`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ input: { type: "dismiss-problem", problemCallId } }),
			});
			if (res.status === 412) { await this.refreshRecord(); return; }
			if (!res.ok) throw new Error(`The dismissal failed (${res.status}).`);
			this.invalidateCanonicalReads();
		} catch (err) {
			this.setError((err as Error).message);
		}
	}

	/** Local detach: cancel the consume, keep the partial tail. The page's
	 *  settle watch adopts the record when the server turn finishes. */
	stop(): void {
		this.connectionGeneration++;
		this.resumingHold = undefined;
		this.refreshTicket = 0;
		this.refresh = "ready";
		this.verifiedMount = false;
		this.retireImagePreview(this.imagePreview?.owner ?? null);
		this.releaseImagePost(this.imagePostOwner);
		this.invalidateCanonicalReads();
		this.consumeAbort?.abort();
		this.consumeAbort = null;
		this.replayDemos = undefined;
		this.streamingIds = new Set();
		this.streamingMessageId = null;
		this.executions = new Map();
		this.setStatus("ready");
	}

	/** Submission snapshots outlive the dock, not the session mount. */
	questionDraft(questionKey: string): QuestionDraft | undefined {
		return this.questionDrafts.get(questionKey);
	}

	saveQuestionDraft(questionKey: string, draft: Partial<QuestionDraft>): void {
		this.questionDrafts.set(questionKey, { ...this.questionDrafts.get(questionKey), ...draft });
	}

	/** Same lifetime and question key as the existing in-memory form draft. */
	questionImageDraft(questionKey: string): ClipboardImageDraft {
		const draft = this.questionDrafts.get(questionKey) ?? {};
		const clipboard = draft.clipboard ??= new ClipboardImageDraft();
		this.questionDrafts.set(questionKey, draft);
		return clipboard;
	}

	private forgetResolvedDrafts(record: readonly LhMessage[], livePendingKey?: string): void {
		const pendingKey = pendingQuestionOf(record)?.key;
		for (const key of this.questionDrafts.keys()) {
			if (key !== pendingKey && key !== livePendingKey) this.questionDrafts.delete(key);
		}
		for (const [id, key] of this.unconfirmedAnswers) {
			if (key !== pendingKey) this.unconfirmedAnswers.delete(id);
		}
	}

	/** Full snapshot swap (the idle settle sync — server canon). */
	setMessages(record: LhMessage[], turnError?: string, availability?: PluginQuestionAvailability, problemAvailability?: PluginProblemAvailability, archive?: ArchivePresentation): void {
		this.invalidateCanonicalReads();
		this.replaceMessages(record, turnError, availability, problemAvailability, archive);
	}

	private replaceMessages(record: LhMessage[], turnError?: string, availability?: PluginQuestionAvailability, problemAvailability?: PluginProblemAvailability, archive?: ArchivePresentation, preparingReplay = false): void {
		if (this.imagePostOwner) return;
		record = copyImmutableData(record);
		const liveAssistants = preparingReplay ? [] : this.tail.filter(message => message.role === "assistant");
		// Use the whole assistant suffix or none; an incomplete occurrence
		// cannot be removed to make a remainder look like a verified match.
		const complete = liveAssistants.every(message => !this.incompleteUsageIds.has(message.id));
		keepAssistantTranscriptMounts(this.base, record, complete ? liveAssistants : []);
		this.mutate(() => {
			this.base = record;
			if (archive) this.adoptArchive(archive);
			this.pluginQuestionAvailability = availability;
			this.pluginProblemAvailability = problemAvailability;
			const problemId = activeProblemOf(record)?.pluginProblem?.problemId;
			for (const key of this.pluginProblemDrafts.keys()) if (key !== problemId) this.pluginProblemDrafts.delete(key);
			if (turnError !== undefined) {
				this.errorValue = { message: turnError };
				this.automaticContinuationBlocked = true;
			}
			this.forgetResolvedDrafts(record);
			const pluginKeys = new Set(pluginQuestionCallsOf(record).map(call => pluginQuestionOccurrenceKey(call.occurrence)));
			for (const key of this.pluginQuestionDrafts.keys()) if (!pluginKeys.has(key)) this.pluginQuestionDrafts.delete(key);
			if (preparingReplay) this.resetTailForReplay();
			else {
				this.replayDemos = undefined;
				this.incompleteUsageIds.clear();
				this.tail = [];
				this.streamingMessageId = null; // the tail (and its slot) is gone
			}
			this.imagePreview = null;
		});
	}

	/**
	 * Append-only adoption (the mid-turn steer/artifact ground rule): swap
	 * in the record — every current base message must still be present
	 * (the server appends only) — keeping the live tail, minus entries the
	 * record already carries by id and optimistic entries it has absorbed
	 * (their server-stamped copies just landed; without this messages double).
	 */
	adoptRecord(record: LhMessage[], archive?: ArchivePresentation): void {
		this.invalidateCanonicalReads();
		this.appendMessages(record, undefined, false, undefined, archive);
	}

	private appendMessages(record: LhMessage[], availability?: PluginQuestionAvailability, updateAvailability = false, problemAvailability?: PluginProblemAvailability, archive?: ArchivePresentation): "full" | "prefix" | undefined {
		if (this.imagePostOwner) return;
		const unsettled = this.statusValue === "submitted" || this.statusValue === "streaming" || this.tail.some(m => m.role === "assistant");
		if (unsettled) {
			if (!hasUnchangedTranscriptPrefix(this.base, record)) return;
			// Adopt write-ahead input (including a host dismissal conclude + ack)
			// and leading steers now. Defer the first generated step and the rest
			// of its turn to full reconcile, which owns the live mount handoff.
			const writeAheadConclude = writeAheadDismissalConcludeIndex(record, this.base.length);
			const firstSavedStep = record.findIndex((message, index) => index >= this.base.length && index !== writeAheadConclude && message.role === "assistant");
			if (firstSavedStep >= 0) {
				record = record.slice(0, firstSavedStep);
				updateAvailability = false; // the metadata describes the full record, not this prefix
			}
		}
		record = copyImmutableData(record);
		const recordIds = new Set(record.map(m => m.id));
		if (this.base.some(m => !recordIds.has(m.id))) return; // the idle full sync handles rewrites
		if (unsettled && archive) {
			// A prefix cannot grant or clear a hold. Still mark imported steers
			// and results that became visible before the full record settled.
			let ids: string[] | undefined;
			if (archive.importedMessageIds) for (const id of archive.importedMessageIds) {
				if (!this.importedIds?.has(id) && recordIds.has(id)) (ids ??= this.archive.importedMessageIds?.slice() ?? []).push(id);
			}
			archive = ids ? { ...this.archive, importedMessageIds: ids } : undefined;
		}
		keepAssistantTranscriptMounts(this.base, record);
		this.mutate(() => {
			this.base = record;
			if (archive) this.adoptArchive(archive);
			if (updateAvailability) { this.pluginQuestionAvailability = availability; this.pluginProblemAvailability = problemAvailability; }
			this.tail = this.tail.filter((m) => !(typeof m.id === "string" && recordIds.has(m.id)) && !absorbed(m, record));
			// Append-only refreshes can precede a live question's durable pose.
			this.forgetResolvedDrafts(record, pendingQuestionOf(this.nativeHistory())?.key);
		});
		// Even an unclipped mid-turn GET can carry a pre-settle snapshot. It
		// must not acknowledge or supersede an in-flight terminal full read.
		return unsettled ? "prefix" : "full";
	}

	/** Automatic mount/sync continuation is never permission to retry a
	 * failed turn. Read current model truth, not a stale React closure. */
	async continueIfOwed(record: readonly LhMessage[]): Promise<void> {
		if (record !== this.base && (record.length !== this.base.length || record.some((m, i) => m.id !== this.base[i]?.id))) return;
		await this.continueCurrent(false);
	}

	private async continueCurrent(initiator: boolean): Promise<void> {
		if (!this.readyRef || this.inputBlocked() || this.automaticContinuationBlocked) return;
		if (needsContinuation(this.base) && this.getState().error === null) {
			await this.sendInput({ type: "continue" }, initiator);
		}
	}

	/** The mount/sync continuation fold (native-messages.ts). */
	static needsContinuation = needsContinuation;

	clearError(): void {
		this.setError(null);
	}
}
