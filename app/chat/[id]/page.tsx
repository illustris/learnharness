import { notFound } from "next/navigation";
import { Chat } from "@/components/chat";
import { archivePresentation, compactionInFlight, effectiveSlotsConfigured, getChat, isTurnRunning, turnFailure, withUserPage } from "@/src/server";

export const dynamic = "force-dynamic";

// Every read below is user data (the chat record, the settings record, and
// the turn/compaction registries, which are keyed per user) — hence the scope.
export default withUserPage(async function ChatPage({
	params,
	searchParams,
}: {
	params: Promise<{ id: string }>;
	searchParams: Promise<{ prompt?: string }>;
}) {
	const [{ id }, { prompt }] = await Promise.all([params, searchParams]);
	const chat = getChat(id);
	if (!chat) notFound();
	// The persistent setup CTA's seed: effectiveSlotsConfigured() counts the
	// operator's slots too (hosted mode); home/new read the same effective view.
	// The server's 503 stays the truth; this only decides whether the pill rides.
	return (
		<Chat
			key={chat.id}
			chatId={chat.id}
			createdAt={chat.createdAt}
			title={chat.title}
			kind={chat.kind ?? "teach"}
			// Wave D: the record IS native agent history — the client view is
			// derived app-side (core/view.ts projectView; GET serves the same
			// native messages).
			initialMessages={chat.messages}
			{...archivePresentation(chat)}
			initialError={turnFailure(chat.id)}
			initialConfigured={effectiveSlotsConfigured()}
			initialPrompt={prompt}
			// A teacher turn that outlived its client: the remounted view must
			// attach (busy shimmer + poll), never resurrect the stale record.
			initiallyInFlight={isTurnRunning(chat.id)}
			initiallyCompacting={compactionInFlight(chat.id)}
		/>
	);
});
