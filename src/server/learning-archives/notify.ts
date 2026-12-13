import { clearExtractionError } from "../../agent/subagents/extraction.ts";
import { emit } from "../../core/event-bus.ts";
import { IMPORT_SETTINGS_SECTIONS } from "../../core/events.ts";
import { owner } from "../../store/learning-archives/paths.ts";
import { clearTurnFailure } from "../turn-runs.ts";
import type { ImportPlan } from "./planner.ts";

/** Called once after durable publication, still inside the applying user's scope.
 * The staged files may already be gone. Only use destination IDs from the plan. */
export function notifyImport(plan: ImportPlan): void {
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
	for (const chatId of chats) {
		emit("record-changed", { chatId });
		emit("side-chats-changed", { chatId });
	}
	for (const chatId of plan.jobChatIds) emit("jobs-changed", { chatId });
	emit("workspace-imported", { sections: IMPORT_SETTINGS_SECTIONS.filter(name => plan.sections.includes(name)) });
}
