"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { sumSteps, type ArchiveAction, type ArchiveLink, type ArchiveNode, type CallUsage, type ImportOptions, type ImportReview, type NodeReview } from "@/src/core";
import { SettingsRow, SettingsSegmentedControl, ThinSelect } from "./controls.tsx";

interface ReviewProps {
	review: ImportReview;
	options: ImportOptions;
	change: (next: ImportOptions) => void;
	disabled: boolean;
	uploadId: string;
	onBusy: (busy: boolean) => void;
}

const button = "rounded-sm border border-border px-3 py-1.5 text-xs font-ui hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50";
const search = "w-full min-w-0 rounded-sm border border-border bg-background p-2 text-xs";
const actionNames = { create: "Create", advance: "Advance", skip: "Skip", fork: "Fork" };
const actions: ArchiveAction[] = ["create", "advance", "skip", "fork"];

function Sessions({ review, options, change, disabled }: ReviewProps) {
	const [query, setQuery] = useState("");
	const [limit, setLimit] = useState(50);
	const term = query.trim().toLowerCase();
	const restore = (options.mode ?? review.mode) === "restore";
	const groups = useMemo(() => {
		const rows: Record<ArchiveAction, ImportReview["sessions"]> = { create: [], advance: [], skip: [], fork: [] };
		for (const row of review.sessions) {
			if (term && ![row.title, row.id, row.status, row.action, row.targetId, ...row.reasons].some(text => text?.toLowerCase().includes(term))) continue;
			rows[row.action].push(row);
		}
		return rows;
	}, [review.sessions, term]);
	function choose(id: string, action: ArchiveAction, targetId?: string) {
		change({ ...options, sessionActions: { ...options.sessionActions, [id]: targetId ? { action, targetId } : { action } } });
	}
	return <section className="space-y-2">
		<h3 className="font-medium">Sessions by preview action</h3>
		{!restore && <p className="text-muted-foreground">Advance keeps the existing session and adds compatible changes. Fork creates a separate copy without replacing the original.</p>}
		<input type="search" aria-label="Search sessions and reasons" className={search} placeholder="Search sessions, status or reasons" value={query} onChange={e => { setQuery(e.target.value); setLimit(50); }} />
		{!actions.some(action => groups[action].length) && <p>No matching sessions.</p>}
		{actions.map(action => groups[action].length > 0 && <div key={action}>
			<h4 className="font-medium">{actionNames[action]} ({groups[action].length})</h4>
			<div className="max-h-64 divide-y divide-border/60 overflow-y-auto">
				{groups[action].slice(0, limit).map(row => {
					const choice = options.sessionActions?.[row.id];
					const title = row.title || row.id;
					return <div key={row.id} className="space-y-1 py-2">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<span className="min-w-0 font-medium">{title}</span>
							{!restore && <ThinSelect ariaLabel={`Action for ${title}`} disabled={disabled || row.choices.length === 1}
								value={choice?.action ?? row.action} onChange={next => choose(row.id, next as ArchiveAction, choice?.targetId)}>
								{row.choices.map(value => <option key={value} value={value}>{actionNames[value]}</option>)}
							</ThinSelect>}
						</div>
						<p className="text-muted-foreground">{row.status} · {row.id}{row.targetId && row.targetId !== row.id && ` → ${row.targetId}`}</p>
						{row.reasons.map((reason, i) => <p key={i}>{reason}</p>)}
						{row.held && <p>Paused until you resume this session.</p>}
						{!restore && row.targets && <label className="block">Target branch (refresh to compare)
							<select className={search} disabled={disabled} value={choice?.targetId ?? ""} onChange={e => choose(row.id, "skip", e.target.value)}>
								<option value="">No branch selected</option>
								{row.targets.map(id => <option key={id} value={id}>{id}</option>)}
							</select>
						</label>}
						{!restore && !row.targets && choice?.targetId && <button type="button" className={button} disabled={disabled} onClick={() => choose(row.id, "skip")}>Clear target branch</button>}
					</div>;
				})}
				{groups[action].length > limit && <button type="button" className={button} onClick={() => setLimit(limit + 50)}>Show more sessions</button>}
			</div>
		</div>)}
	</section>;
}

function matches(node: ArchiveNode, term: string) {
	if (!term) return true;
	return node.id.toLowerCase().includes(term) || node.name.toLowerCase().includes(term) || node.statement.toLowerCase().includes(term);
}

function NodeText({ node }: { node: ArchiveNode }) {
	return <div><p className="font-medium">{node.name} <span className="font-normal text-muted-foreground">({node.id})</span></p><p>{node.statement}</p></div>;
}

function NodeMatch({ node, destinations, suggestion, selected, link, disabled }: {
	node: NodeReview; destinations: Map<string, ArchiveNode>; suggestion?: string; selected?: string;
	link: (target: string) => void; disabled: boolean;
}) {
	const [query, setQuery] = useState("");
	const term = query.trim().toLowerCase();
	const current = destinations.get(node.targetId);
	const target = selected ? destinations.get(selected) : current;
	const proposed = suggestion && destinations.get(suggestion);
	// Keep the native selector bounded even for a large destination graph.
	const choices = new Set<string>();
	if (selected) choices.add(selected);
	if (suggestion) choices.add(suggestion);
	const deterministic = new Set(node.suggestions);
	for (const id of deterministic) if (destinations.has(id)) choices.add(id);
	const limit = choices.size + 50;
	let truncated = false;
	for (const dest of destinations.values()) {
		if (!matches(dest, term) || choices.has(dest.id)) continue;
		if (choices.size === limit) {
			truncated = true;
			break;
		}
		choices.add(dest.id);
	}
	return <div className="grid gap-2 border-t border-border/60 py-3 md:grid-cols-2 md:gap-4">
		<div className="min-w-0 space-y-1">
			<NodeText node={node} />
			<p className="text-muted-foreground">Preview target: {node.targetId}{current ? " (existing)" : ""}</p>
			{node.suggestions.length > 0 && <p>Matching statement: {node.suggestions.map(id => destinations.get(id)?.name ?? id).join(", ")}</p>}
			{suggestion && <p>Auditor suggested a paraphrase.</p>}
		</div>
		<div className="min-w-0 space-y-1">
			<input type="search" aria-label={`Search destinations for ${node.name}`} className={search} placeholder="Destination ID, name or statement" value={query} disabled={disabled} onChange={e => setQuery(e.target.value)} />
			<select aria-label={`Link ${node.name} to destination`} className={search} disabled={disabled} value={selected ?? ""} onChange={e => link(e.target.value)}>
				<option value="">{current ? "Use automatic mapping" : "Keep separate"}</option>
				{Array.from(choices, id => <option key={id} value={id}>
					{suggestion === id ? "Suggested: " : deterministic.has(id) ? "Same statement: " : ""}{destinations.get(id)?.name} ({id})
				</option>)}
			</select>
			{truncated && <p className="text-muted-foreground">Refine your search to see more destinations.</p>}
			{proposed && proposed !== target && <div className="border-l-2 border-border pl-2"><p>Suggested paraphrase:</p><NodeText node={proposed} /></div>}
			{target && <NodeText node={target} />}
		</div>
	</div>;
}

interface Batch {
	links: ArchiveLink[];
	model: string;
	usage: CallUsage | null;
	hasMore: boolean;
}

function GraphMatches({ review, options, change, disabled, uploadId, onBusy }: ReviewProps) {
	const [query, setQuery] = useState("");
	const [limit, setLimit] = useState(10);
	const [suggestedOnly, setSuggestedOnly] = useState(false);
	const [initial] = useState(options);
	const [running, setRunning] = useState(false);
	const [error, setError] = useState("");
	const [batches, setBatches] = useState<Batch[]>([]);
	const controller = useRef<AbortController | null>(null);
	useEffect(() => () => controller.current?.abort(), []);
	const destinations = useMemo(() => new Map(review.destinations.map(node => [node.id, node])), [review.destinations]);
	const unresolved = useMemo(() => review.nodes.filter(node => !destinations.has(node.targetId) && !node.suggestions.length), [review.nodes, destinations]);
	const total = Math.ceil(unresolved.length / 10);
	const last = batches.at(-1);
	const complete = last?.hasMore === false;
	const suggestions = useMemo(() => {
		const pairs = new Map<string, string>();
		for (const batch of batches) for (const { id, linkTo } of batch.links) pairs.set(id, linkTo);
		return pairs;
	}, [batches]);
	const usage = useMemo(() => sumSteps(batches.flatMap(batch => batch.usage ?? [])), [batches]);
	const links = useMemo(() => new Map(options.links?.map(({ id, linkTo }) => [id, linkTo])), [options.links]);
	const term = query.trim().toLowerCase();
	const filtered = useMemo(() => {
		if (!term && !suggestedOnly) return review.nodes;
		return review.nodes.filter(node => (!suggestedOnly || suggestions.has(node.id)) && matches(node, term));
	}, [review.nodes, term, suggestedOnly, suggestions]);
	const stale = initial.links !== options.links || initial.sessionActions !== options.sessionActions || review.mode !== "merge";

	function link(id: string, linkTo: string) {
		const next = (options.links ?? []).filter(pair => pair.id !== id);
		if (linkTo) next.push({ id, linkTo });
		change({ ...options, links: next });
	}
	async function suggest() {
		if (controller.current) return;
		const task = new AbortController();
		controller.current = task;
		setRunning(true); setError(""); onBusy(true);
		try {
			// Only completed pages advance the cursor. Retry never rebills an earlier success.
			for (let page = batches.length; ; page++) {
				const response = await fetch(`/api/learning-archives/uploads/${uploadId}/suggest`, {
					method: "POST", headers: { "Content-Type": "application/json" }, signal: task.signal,
					body: JSON.stringify({ previewId: review.previewId, page }),
				});
				if (!response.ok) {
					const detail = await response.json().catch(() => null);
					task.signal.throwIfAborted();
					setError(detail?.error ?? "Could not request suggestions. You can still match nodes manually.");
					return;
				}
				const batch: Batch = await response.json();
				task.signal.throwIfAborted();
				setBatches(previous => [...previous, batch]);
				if (!batch.hasMore) break;
			}
		} catch {
			setError(task.signal.aborted ? "Suggestions cancelled." : "Could not request suggestions. You can still match nodes manually.");
		} finally {
			controller.current = null;
			setRunning(false); onBusy(false);
		}
	}
	return <section className="space-y-2">
		<h3 className="font-medium">Graph links</h3>
		<p className="text-muted-foreground">Compare incoming and destination nodes. Linking adds evidence and keeps the destination wording. Suggestions are never linked automatically.</p>
		{total > 0 && (review.auditor ? <div className="space-y-2 rounded-sm border border-border p-3">
			<p>Auditor: {review.auditor}. {unresolved.length} unresolved nodes in {total} {total === 1 ? "batch" : "batches"} of up to 10. Inference may incur charges or use subscription limits.</p>
			<p className="text-muted-foreground">Sends node names, statements, matched aliases and temporary labels, not sessions or notes. Cancellation cannot undo charges for work already sent.</p>
			{running ? <button className={button} type="button" onClick={() => controller.current?.abort()}>Cancel suggestions</button>
				: !complete && <button className={button} type="button" disabled={disabled || stale} onClick={suggest}>{batches.length ? "Resume suggestions" : "Suggest paraphrases"}</button>}
			{stale && !complete && <p>Refresh the preview before requesting suggestions.</p>}
			<p role="status">{running && `Requesting batch ${batches.length + 1} of ${total}...`}
				{last && ` ${batches.length} completed. ${suggestions.size} suggested links. ${last.model}: `}
				{last && (usage.inputTokens === undefined ? "No token usage reported." :
					`${usage.inputTokens} input, ${usage.outputTokens ?? 0} output, ${usage.cacheReadTokens ?? 0} cache read, ${usage.cacheWriteTokens ?? 0} cache write tokens.`)}
			</p>
			{error && <p className="text-destructive" role="alert">{error}</p>}
		</div> : <p>Paraphrase suggestions unavailable. Enable graph extraction and configure an auditor, or match manually.</p>)}
		<input type="search" aria-label="Search incoming nodes" placeholder="Search incoming nodes" className={search} value={query} onChange={e => { setQuery(e.target.value); setLimit(10); }} />
		{suggestions.size > 0 && <label className="flex items-center gap-2">
			<input type="checkbox" checked={suggestedOnly} onChange={e => { setSuggestedOnly(e.target.checked); setLimit(10); }} />
			Show only auditor suggestions ({suggestions.size})
		</label>}
		<div className="max-h-96 overflow-y-auto">
			{filtered.slice(0, limit).map(node => <NodeMatch key={node.id} node={node} destinations={destinations} selected={links.get(node.id)}
				suggestion={suggestions.get(node.id)} link={target => link(node.id, target)} disabled={disabled || running} />)}
			{!filtered.length && <p>No matching nodes.</p>}
			{filtered.length > limit && <button className={button} type="button" onClick={() => setLimit(limit + 10)}>Show more nodes</button>}
		</div>
	</section>;
}

export function ArchiveReview(props: ReviewProps) {
	const { review, options, change, disabled } = props;
	const mode = options.mode ?? review.mode;
	const graph = options.graph ?? "preserve";
	return <div className="min-w-0 space-y-4 break-words text-xs">
		<SettingsRow label="Import mode" hint={review.canRestore
			? "Restore available. Restoring imports every session and preserves graph IDs. It can replace portable preferences. Merge keeps existing preferences."
			: "Restore requires a whole workspace archive and a destination with no sessions, jobs, graph data, sources, organization or Flashcards. Merge keeps existing data."}>
			<ThinSelect ariaLabel="Import mode" value={mode} disabled={disabled} onChange={value => change(value === "restore"
				? { mode: "restore", graph: "preserve" }
				: { ...options, mode: "merge", enablePrompts: false })}>
				<option value="merge">Merge</option><option value="restore" disabled={!review.canRestore}>Restore</option>
			</ThinSelect>
		</SettingsRow>
		<SettingsRow label="Graph evidence" hint={mode === "restore" ? "Restore includes the full graph. Choose Merge to omit it."
			: "Omit imports sessions only, without graph coverage, notes or workspace preferences. References may be unbound."}>
			<SettingsSegmentedControl label="Graph evidence" value={graph} disabled={disabled || mode === "restore"}
				options={[{ value: "preserve", label: "Preserve" }, { value: "omit", label: "Omit" }]}
				onChange={value => change(value === "omit" ? { mode: "merge", graph: "omit", sessionActions: options.sessionActions } : { ...options, graph: "preserve" })} />
		</SettingsRow>
		{!!review.sessions.length && <Sessions {...props} />}
		{mode === "merge" && graph === "preserve" && !!review.nodes.length && (review.destinations.length
			? <GraphMatches key={`${props.uploadId}:${review.previewId}`} {...props} /> : <p>No destination nodes to match.</p>)}
		{graph === "preserve" && !!review.prompts.length && <section className="space-y-2">
			<h3 className="font-medium">Imported prompt overrides</h3>
			{review.prompts.map(prompt => <details key={prompt.id}>
				<summary>{prompt.id} ({prompt.enabled ? "enabled" : "disabled"} in archive)</summary>
				<pre className="max-h-52 overflow-y-auto whitespace-pre-wrap rounded-sm bg-muted p-2">{prompt.text || "(empty)"}</pre>
			</details>)}
			<label className="flex items-center gap-2"><input type="checkbox" disabled={disabled || !review.prompts.some(prompt => prompt.enabled)} checked={!!options.enablePrompts}
				onChange={e => change({ ...options, enablePrompts: e.target.checked })} />Enable imported prompt overrides</label>
			<p className="text-muted-foreground">Review the instructions before enabling them. New text stays inactive by default. Only overrides enabled in the archive are eligible.</p>
		</section>}
	</div>;
}
