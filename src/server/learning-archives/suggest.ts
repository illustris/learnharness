import { piEngineForSpec } from "../../agent/models.ts";
import { suggestArchiveLinks } from "../../agent/subagents/extraction.ts";
import { connectionBackgroundAllowed, isSubscriptionProvider } from "../../agent/subscription-connections.ts";
import type { GraphNode } from "../../core/contracts/graph.ts";
import type { ArchiveLink, ImportReview } from "../../core/learning-archives.ts";
import { createPropositionCandidateSearch, propositionCandidateBatch, type CandidateProposition } from "../../core/proposition-candidates.ts";
import { resolveRoleSpec } from "../../core/settings-resolution.ts";
import { ROLE_SLOT } from "../../core/settings.ts";
import { owner } from "../../store/learning-archives/paths.ts";
import { ArchiveError } from "../../store/learning-archives/records.ts";
import { providerKeyPresent } from "../keys.ts";
import { refreshConnectionCatalog, refreshOperatorCatalog } from "../model-catalog.ts";
import { inferenceSettings } from "../stores.ts";
import { choice } from "./selection.ts";

const pageSize = 10;

function destinationSpec() {
	const { record } = inferenceSettings();
	return record?.graph?.enabled === false ? undefined : resolveRoleSpec("auditor", record);
}

/** Only the configured label is needed at preview. Don't refresh catalogs,
 * check connections or construct an engine unless the learner requests it. */
export function archiveAuditor(): string | undefined {
	owner();
	const spec = destinationSpec();
	return spec && `${spec.provider}:${spec.id}`;
}

// Catalog refreshes are shared. Cancel this wait, not another user's refresh.
async function prepare(refresh: Promise<void>, signal: AbortSignal) {
	const { promise, reject } = Promise.withResolvers<never>();
	const stop = () => reject(signal.reason);
	signal.addEventListener("abort", stop, { once: true });
	try { await Promise.race([refresh, promise]); }
	finally { signal.removeEventListener("abort", stop); }
}

function checkedSpec(model: string | undefined) {
	const spec = destinationSpec();
	if (!spec) throw new ArchiveError(503, "auditor_unavailable", "Enable graph extraction and configure an auditor to request suggestions.");
	if (model !== `${spec.provider}:${spec.id}`) {
		throw new ArchiveError(409, "preview_stale", "The auditor changed. Refresh the preview before requesting suggestions.");
	}
	return spec;
}

export async function suggestLinks(
	review: ImportReview, destinations: GraphNode[], page: number, signal: AbortSignal,
): Promise<{ links: ArchiveLink[]; model: string; usage: unknown; hasMore: boolean }> {
	owner();
	choice(review.mode === "merge" && Number.isSafeInteger(page) && page >= 0);
	const timeout = AbortSignal.timeout(60_000);
	const cancel = AbortSignal.any([signal, timeout]);
	let running = false;
	try {
		cancel.throwIfAborted();
		const live = new Set(destinations.map(node => node.id));
		const propositions: CandidateProposition[] = [];
		let skip = page * pageSize;
		let hasMore = false;
		for (const { id, name, statement, targetId, suggestions } of review.nodes) {
			if (live.has(targetId) || suggestions.length) continue;
			if (skip > 0) { skip--; continue; }
			if (propositions.length === pageSize) { hasMore = true; break; }
			propositions.push({ id, name, statement, aliases: [] });
		}
		const model = review.auditor;
		const empty = { links: [], model: model ?? "", usage: null, hasMore };
		if (!propositions.length || !destinations.length) return empty;
		const batch = propositionCandidateBatch(createPropositionCandidateSearch(destinations), propositions, propositions);
		if (!batch.candidates.length) return empty;

		const operator = refreshOperatorCatalog();
		if (operator) await prepare(operator, cancel);
		cancel.throwIfAborted();
		let spec = checkedSpec(model);
		if (isSubscriptionProvider(spec.provider)) {
			await prepare(refreshConnectionCatalog(spec.provider), cancel);
			cancel.throwIfAborted();
			spec = checkedSpec(model);
		}
		if (!providerKeyPresent(spec.provider)) {
			throw new ArchiveError(503, "provider_key_missing", "Check the auditor connection in Settings before requesting suggestions.");
		}
		if (!connectionBackgroundAllowed(spec.provider)) {
			throw new ArchiveError(403, "background_disabled", "Enable background use for the auditor connection to request suggestions.");
		}
		const engine = piEngineForSpec(spec, true, undefined, () => inferenceSettings().record?.models?.[ROLE_SLOT.auditor]?.cacheRetention);
		running = true;
		const verdict = await suggestArchiveLinks(engine, propositions, batch, cancel);
		cancel.throwIfAborted();
		return { ...verdict, model: `${spec.provider}:${spec.id}`, hasMore };
	} catch (error) {
		if (signal.aborted) throw new ArchiveError(408, "suggestions_cancelled", "Suggestions cancelled.");
		if (timeout.aborted) throw new ArchiveError(504, "suggestions_timeout", "Suggestions timed out. You can still review links manually.");
		if (!running && error instanceof ArchiveError) throw error;
		throw running
			? new ArchiveError(502, "suggestions_failed", "The auditor could not suggest links. You can still review links manually.")
			: new ArchiveError(503, "auditor_unavailable", "The destination auditor is unavailable. Check your model settings.");
	}
}
