import { createHash } from "node:crypto";
import {
	archiveCanonical, comparableHistory, normalizedSession, sessionComponents,
	type SessionBundle, type SessionReceipt,
} from "../../core/learning-archives.ts";

export function sessionHash(value: unknown): string {
	return createHash("sha256").update(archiveCanonical(value), "utf8").digest("hex");
}

function componentHashes(bundle: SessionBundle): Record<string, string> {
	return Object.fromEntries(Object.entries(sessionComponents(bundle)).map(([key, value]) => [key, sessionHash(value)]));
}

// Both bundles have already been mapped into destination ID space. The
// accepted source, not the potentially enriched destination, identifies a replay.
export function sessionReceipt(source: SessionBundle, destination: SessionBundle): SessionReceipt {
	return {
		source: componentHashes(source),
		destination: componentHashes(destination),
		prefix: comparableHistory(source).map(sessionHash),
		snapshot: sessionHash(normalizedSession(source)),
	};
}

export function matchingBase(local: SessionBundle, incoming: SessionBundle, receipt: SessionReceipt): boolean {
	const a = local.chat, b = incoming.chat;
	return a.id === b.id && a.createdAt === b.createdAt && (a.kind ?? "teach") === (b.kind ?? "teach")
		&& [local, incoming].every(bundle => {
			const history = comparableHistory(bundle);
			return history.length >= receipt.prefix.length
				&& receipt.prefix.every((hash, index) => sessionHash(history[index]) === hash);
		});
}

export function chooseBranch(incoming: SessionBundle, branches: { id: string; receipt: SessionReceipt }[]): string[] {
	if (!branches.length) return [];
	const snapshot = sessionHash(normalizedSession(incoming));
	const prefix = comparableHistory(incoming).map(sessionHash);
	const candidates = new Set<string>();
	let best = -1;
	for (const { id, receipt } of branches) {
		if (receipt.prefix.length > prefix.length || !receipt.prefix.every((hash, index) => hash === prefix[index])) continue;
		const score = receipt.snapshot === snapshot ? Infinity : receipt.prefix.length;
		if (score < best) continue;
		if (score > best) candidates.clear();
		best = score;
		candidates.add(id);
	}
	return [...candidates];
}
