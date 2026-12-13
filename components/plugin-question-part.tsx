"use client";

import type { LhViewPart } from "@/src/core";
import { readPluginQuestionAnswer, readPluginQuestionCancellation } from "@/src/core";
import { usePlugins } from "./plugins";
import { SubmittedImages } from "./submitted-images";
import { PluginQuestionAnswered } from "./plugin-question-slots";
import { ImportedPartContext, useImportedPart } from "./imported-part-context";

/** Visibility boundary precedes all generic tool/input/error rendering. */
export function PluginQuestionPart({ part, chatId }: { part: LhViewPart; chatId: string }) {
	const { snapshot: plugins } = usePlugins();
	const imported = useImportedPart(part);
	const annotation = part.pluginQuestion;
	if (!annotation) return null;
	if (annotation.status === "posed") {
		const snapshot = annotation.snapshot;
		const answer = readPluginQuestionAnswer(part.result?.details ?? part.output, snapshot);
		if (answer) {
			const registration = imported ? undefined : plugins.questionRenderers?.find(entry => entry.pluginId === snapshot.pluginId && entry.renderer.id === snapshot.typeId && entry.renderer.supportedContractVersions.includes(snapshot.contractVersion));
			return <ImportedPartContext.Provider value={imported}>
				<PluginQuestionAnswered snapshot={snapshot} answer={answer} chatId={chatId} registration={registration} />
				<SubmittedImages images={answer.images?.answer} />
			</ImportedPartContext.Provider>;
		}
		const cancellation = readPluginQuestionCancellation(part.result?.details ?? part.output, snapshot);
		if (cancellation) return <p className="py-1 text-xs text-muted-foreground">Question dismissed</p>;
		if (imported) return <p className="whitespace-pre-wrap text-sm">{snapshot.input.question}</p>;
	}
	return <p role="status" className="py-1 text-xs text-muted-foreground">{annotation.status === "unreadable" || part.state === "output-error" ? "Question unavailable" : "Preparing question…"}</p>;
}
