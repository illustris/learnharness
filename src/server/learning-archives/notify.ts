import { clearExtractionError } from "../../agent/subagents/extraction.ts";
import { emit } from "../../core/event-bus.ts";
import { IMPORT_SETTINGS_SECTIONS } from "../../core/events.ts";
import { owner } from "../../store/learning-archives/paths.ts";
import { routeMutation } from "../session-sync/signals.ts";
import { clearTurnFailure } from "../turn-runs.ts";
import type { ImportPlan } from "./planner.ts";

const graphKinds: Record<string, true> = {
	nodes: true, chains: true, sessions: true, coverage: true, organization: true, positions: true, "graph-format": true,
};

/** Called once after durable publication, still inside the applying user's scope.
 * The staged files may already be gone. Only use destination IDs from the plan. */
export function notifyImport(plan: ImportPlan, sourcePeerId?: string): void {
	if (!plan.changes.length) return;
	owner();
	const chats = plan.result.sessionIds;
	for (const chatId of chats) {
		clearTurnFailure(chatId);
		clearExtractionError(chatId);
	}
	if (chats.length) emit("chats-changed", {});
	// Node provenance also contributes missing-source groups to the directory.
	if (chats.length || plan.changes.some(({ kind }) => kind === "nodes" || kind === "sources" || kind === "organization")) {
		emit("sources-changed", {});
	}
	// Journal publication bypasses the stores. A replaced chat already covers its jobs.
	const published = plan.jobChatIds.size && chats.length ? new Set(chats) : undefined;
	for (const chatId of chats) {
		emit("record-changed", { chatId });
		emit("side-chats-changed", { chatId });
		routeMutation({ kind: "created", chatId }, sourcePeerId);
	}
	for (const chatId of plan.jobChatIds) {
		emit("jobs-changed", { chatId });
		if (!published?.has(chatId)) routeMutation({ kind: "saved", chatId }, sourcePeerId);
	}
	if (plan.changes.some(({ kind }) => graphKinds[kind])) routeMutation({ kind: "graph" }, sourcePeerId);
	const sections = IMPORT_SETTINGS_SECTIONS.filter(name => plan.sections.includes(name));
	emit("workspace-imported", sourcePeerId === undefined ? { sections } : { sections, sync: true });
}
