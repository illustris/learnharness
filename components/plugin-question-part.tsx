"use client";

import type { LhViewPart } from "@/src/core";
import { readPluginQuestionAnswer, readPluginQuestionCancellation } from "@/src/core";
import { usePlugins } from "./plugins";
import { SubmittedImages } from "./submitted-images";
import { PluginQuestionAnswered } from "./plugin-question-slots";
import { DismissedQuestionCard } from "./dismissed-question-card";
import { ImportedPartContext, useImportedPart } from "./imported-part-context";

export function pluginQuestionTranscript(part: LhViewPart, shownInDock: boolean, imported = part.imported === true) {
	const annotation = part.pluginQuestion;
	if (!annotation) return { kind: "hidden" as const };
	const details = part.result?.details ?? part.output;
	if (annotation.status === "posed") {
		const snapshot = annotation.snapshot;
		const answer = readPluginQuestionAnswer(details, snapshot);
		if (answer) return { kind: "answered" as const, answer, snapshot };
		const cancellation = readPluginQuestionCancellation(details, snapshot);
		if (cancellation) return cancellation.reason === "dismissed"
			? { kind: "dismissed" as const, label: snapshot.label, question: snapshot.input.question }
			: { kind: "status" as const, unavailable: true };
		if (imported) return { kind: "archived" as const, question: snapshot.input.question };
		if (shownInDock && part.state !== "output-error") return { kind: "hidden" as const };
	} else if (annotation.status === "unreadable" && part.state === "output-available") {
		// The view binds plugin cancellations to their exact occurrence. An
		// explicit dismissal still belongs in history; don't recover its text
		// from untrusted tool arguments when the saved prompt is unreadable.
		if (readPluginQuestionCancellation(details)?.reason === "dismissed") return { kind: "dismissed" as const, label: "Question", question: undefined };
	}
	return { kind: "status" as const, unavailable: annotation.status === "unreadable" || part.state === "output-error" };
}

/** Visibility boundary precedes all generic tool/input/error rendering.
 *  `shownInDock`: this part is the pending question the dock is showing.
 *  The dock then carries it, so the transcript shows nothing for it. */
export function PluginQuestionPart({ part, chatId, shownInDock = false }: { part: LhViewPart; chatId: string; shownInDock?: boolean }) {
	const { snapshot: plugins } = usePlugins();
	const imported = useImportedPart(part);
	const presentation = pluginQuestionTranscript(part, shownInDock, imported);
	if (presentation.kind === "hidden") return null;
	if (presentation.kind === "archived") return <p className="whitespace-pre-wrap text-sm">{presentation.question}</p>;
	if (presentation.kind === "answered") {
		const { snapshot, answer } = presentation;
		const registration = imported ? undefined : plugins.questionRenderers?.find(entry => entry.pluginId === snapshot.pluginId && entry.renderer.id === snapshot.typeId && entry.renderer.supportedContractVersions.includes(snapshot.contractVersion));
		return <ImportedPartContext.Provider value={imported}>
			<PluginQuestionAnswered snapshot={snapshot} answer={answer} chatId={chatId} registration={registration} />
			<SubmittedImages images={answer.images?.answer} />
		</ImportedPartContext.Provider>;
	}
	if (presentation.kind === "dismissed") return <DismissedQuestionCard label={presentation.label} question={presentation.question} />;
	return <p role="status" className="py-1 text-xs text-muted-foreground">{presentation.unavailable ? "Question unavailable" : "Preparing question…"}</p>;
}
