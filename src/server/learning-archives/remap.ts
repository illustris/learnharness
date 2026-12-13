import { healEncodedArguments } from "../../core/argument-heal.ts";
import { resolveTargetId } from "../../core/chains.ts";
import { collectCitations, serializeCitation } from "../../core/citations.ts";
import type { SessionBundle } from "../../core/learning-archives.ts";
import { newGraphContextMessage, type GraphContextPick } from "../../core/native-messages.ts";
import { stripModelValueDebris } from "../../core/value-debris.ts";
import type { ArchiveGraph } from "../../store/learning-archives/graph.ts";

type Ids = Map<string, string>;
interface References { nodes: Set<string>; sources: Set<string> }
interface Remap {
	graph: ArchiveGraph;
	nodes: Ids;
	sources: Ids;
	jobs: Ids;
	messages: Ids;
	warnings: string[];
}
type Row = Record<string, unknown>;
function row(value: unknown): value is Row {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

export function collectReferences(bundle: SessionBundle, graph: ArchiveGraph) {
	const refs = { nodes: new Set<string>(), sources: new Set<string>() };
	visit(bundle, graph, refs);
	return refs;
}

export function remapBundle(bundle: SessionBundle, args: Remap): SessionBundle {
	const copy = structuredClone(bundle);
	visit(copy, args.graph, undefined, args);
	return copy;
}

// Resolve parents first: citations and compaction boundaries can precede their targets.
function messageIds({ chat }: SessionBundle, args: Remap) {
	const threads = new Map<string, string>();
	const remember = (from: string, to: string) => {
		if (from !== to) args.messages.set(from, to);
	};
	for (const m of chat.messages) {
		if (m.role !== "custom" || !row(m.details)) continue;
		if (m.customType === "probe-handoff") remember(m.id, `steer_probe_${args.sources.get(chat.id) ?? chat.id}`);
		if (m.customType === "subagent-abort" || m.customType === "subagent-steer") {
			const job = m.details.jobId as string;
			remember(m.id, `steer_${args.jobs.get(job) ?? job}`);
		}
	}
	for (const { id, anchor } of chat.sideChats ?? []) {
		const next = args.messages.get(anchor.messageId);
		if (next && id === `side_${anchor.messageId}`) threads.set(id, `side_${next}`);
	}
	for (const m of chat.messages) {
		if (m.role !== "custom" || !row(m.details) || !["side-question", "side-question-told"].includes(m.customType)) continue;
		const old = m.details.threadId as string;
		const next = threads.get(old);
		if (!next) continue;
		for (const prefix of ["exchange_", "told_"]) {
			const base = prefix + old;
			if (m.id === base || m.id.startsWith(base + "_")) remember(m.id, prefix + next + m.id.slice(base.length));
		}
	}
	return threads;
}

// The same physical walk discovers dependencies and edits a detached copy. Never
// descend through an arbitrary tool payload or read a plugin schema here.
function visit(bundle: SessionBundle, graph: ArchiveGraph, refs?: References, edit?: Remap) {
	const { chat } = bundle;
	const owner = chat.id;
	const threads = edit && messageIds(bundle, edit);
	const stale = new Set<string>();
	function mapped(id: string, map?: Ids) {
		const next = map?.get(id) ?? id;
		if (next !== id) stale.add(id);
		return next;
	}
	function source(id: string) {
		refs?.sources.add(id);
		return mapped(id, edit?.sources);
	}
	function node(id: string) {
		refs?.nodes.add(id);
		return mapped(id, edit?.nodes);
	}
	function binding(value: unknown, key = "messageId") {
		if (edit && row(value) && typeof value[key] === "string") value[key] = mapped(value[key], edit.messages);
	}
	function citations(text: string) {
		let out = "", offset = 0;
		for (const { citation, start, end } of collectCitations(text)) {
			const chatId = source(citation.chatId);
			const messageId = citation.chatId === owner ? mapped(citation.messageId, edit?.messages) : citation.messageId;
			if (chatId === citation.chatId && messageId === citation.messageId) continue;
			out += text.slice(offset, start) + serializeCitation({ ...citation, chatId, messageId });
			offset = end;
		}
		return offset ? out + text.slice(offset) : text;
	}
	function fields(value: unknown, keys: string[]) {
		if (!row(value)) return;
		for (const key of keys) if (typeof value[key] === "string") {
			const next = citations(value[key]);
			if (edit) value[key] = next;
		}
	}
	function side(entries: unknown) {
		if (!Array.isArray(entries)) return;
		for (const entry of entries) if (row(entry)) {
			fields(entry, ["text"]);
			for (const key of ["quotes", "quoteCitations"]) {
				const quotes = entry[key];
				if (Array.isArray(quotes)) quotes.forEach((quote, i) => {
					const next = citations(quote);
					if (edit) quotes[i] = next;
				});
			}
		}
	}
	function targets(input: unknown) {
		if (!row(input) || !("target" in input)) return;
		const { target } = healEncodedArguments(input, { properties: { target: { type: "array" } } }) as Row;
		if (!Array.isArray(target)) return;
		const next = target.map(raw => {
			if (typeof raw !== "string") return raw;
			const resolved = resolveTargetId(raw, graph.nodes);
			const id = resolved ?? stripModelValueDebris(raw);
			if (!resolved && !id.startsWith("n_")) return raw;
			const dest = node(id);
			if (raw !== dest) stale.add(raw);
			return dest;
		});
		if (edit && next.some((v, i) => v !== target[i])) input.target = typeof input.target === "string" ? JSON.stringify(next) : next;
	}
	function envelope(text: string, keys: string[]) {
		if (!text.includes("lh-citation:")) return text;
		let copy: unknown;
		try { copy = JSON.parse(text); } catch { return text; }
		if (!row(copy)) return text;
		const before = keys.map(k => copy[k]);
		fields(copy, keys);
		return keys.some((k, i) => copy[k] !== before[i]) ? JSON.stringify(copy) : text;
	}
	if (edit) {
		chat.id = mapped(owner, edit.sources);
		for (const job of bundle.jobs) {
			job.id = mapped(job.id, edit.jobs);
			job.chatId = mapped(job.chatId, edit.sources);
		}
		for (const turn of chat.turns ?? []) binding(turn);
	}
	for (const thread of chat.sideChats ?? []) {
		if (edit) {
			thread.id = mapped(thread.id, threads);
			const old = thread.anchor.messageId;
			binding(thread.anchor);
			thread.anchor.partId = thread.anchor.messageId + thread.anchor.partId.slice(old.length);
		}
		side(thread.messages);
		side(thread.contextSnapshot);
	}
	const summaries: string[] = [];
	// A call id is not unique, even within a single assistant batch.
	const calls = new Map<string, Map<number, { name: string; arguments: unknown }>>();
	for (const m of chat.messages) {
		if (edit) m.id = mapped(m.id, edit.messages);
		if (m.role === "user") {
			if (typeof m.content === "string") fields(m, ["content"]);
			else for (const b of m.content) if (b.type === "text") fields(b, ["text"]);
			continue;
		}
		if (m.role === "assistant") {
			calls.clear();
			for (const annotation of Object.values(m.lhQuestions ?? {})) if (row(annotation)) binding(annotation.occurrence);
			for (const [index, b] of m.content.entries()) if (b.type === "toolCall") {
				let batch = calls.get(b.id);
				if (!batch) calls.set(b.id, batch = new Map());
				batch.set(index, b);
				if (b.name === "problem") targets(b.arguments);
				if (b.name === "list_propositions" && typeof b.arguments.session === "string") {
					const next = source(b.arguments.session);
					if (edit) b.arguments.session = next;
				}
			}
			continue;
		}
		const d = row(m.details) ? m.details : undefined;
		if (m.role === "toolResult") {
			const batch = calls.get(m.toolCallId);
			if (batch) for (const [index, call] of batch) {
				if (call.name !== m.toolName || (m.lhQuestionOccurrence && index !== m.lhQuestionOccurrence.contentIndex)) continue;
				batch.delete(index);
				if (row(d?.pluginProblem) && call.name !== "problem") targets(call.arguments);
				break;
			}
			if (row(d?.pluginProblem)) targets(d.pluginProblem.input);
			binding(m.lhQuestionOccurrence);
			if (d?.kind === "plugin-question-cancelled") binding(d.occurrence);
			const first = m.content[0];
			if (edit && !m.isError) {
				if (["research", "visual", "demo", "pdf"].includes(m.toolName)) {
					const ack = (s: string) => s.replace(/^Dispatched \(job ([^)]+)\)\./, (_, id: string) => `Dispatched (job ${mapped(id, edit.jobs)}).`);
					if (first?.type === "text") first.text = ack(first.text);
					if (typeof m.details === "string") m.details = ack(m.details);
				} else if (d?.dispatched === true && typeof d.jobId === "string") d.jobId = mapped(d.jobId, edit.jobs);
			}
			if (d && typeof d.kind === "string" && ["quiz", "ask", "explain", "plugin-question"].includes(d.kind)) {
				const keys = d.kind === "plugin-question" ? ["thinking", "readingThinking"] : ["text", "other", "thinking", "readingThinking", "note", "thinkingWhileReading"];
				fields(d, keys);
				if (first?.type === "text") {
					const next = envelope(first.text, keys);
					if (edit) first.text = next;
				}
			}
			continue;
		}
		if (!d) continue;
		switch (m.customType) {
			case "probe-handoff": if (edit) d.chatId = chat.id; break;
			case "subagent-steer": case "subagent-abort":
				if (edit) d.jobId = mapped(d.jobId as string, edit.jobs);
				break;
			case "compaction":
				binding(d, "firstKeptMessageId");
				summaries.push(m.content);
				break;
			case "graph-context": {
				const picks = d.propositions as GraphContextPick[];
				let changed = false;
				for (const pick of picks) {
					const next = node(pick.id);
					if (edit && next !== pick.id) { pick.id = next; changed = true; }
				}
				if (changed) m.content = newGraphContextMessage(picks, d.chains as string[]).content;
				break;
			}
			case "practice-thinking": fields(d, ["text"]); fields(m, ["content"]); break;
			case "plugin-problem-submission": {
				fields(d, ["thinking"]);
				const next = envelope(m.content, ["thinking"]);
				if (edit) m.content = next;
				break;
			}
			case "side-question": case "side-question-told": {
				const old = d.threadId as string;
				const next = mapped(old, threads);
				if (edit && next !== old) {
					d.threadId = next;
					m.content = m.content.replace(`\nConversation: ${old}\n`, () => `\nConversation: ${next}\n`);
				}
				side(d.updates);
				side(d.snapshot);
				fields(m, ["content"]);
				break;
			}
		}
	}
	if (edit && summaries.some(text => [...stale].some(id => text.includes(id)))) {
		edit.warnings.push("A historical compaction summary may contain stale references. Its wording was preserved.");
	}
}
