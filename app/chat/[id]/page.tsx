import { notFound } from "next/navigation";
import { ChatFromSeed } from "@/components/chat";
import { serializeSessionSeed } from "@/components/session-seed";
import { compactionInFlight, effectiveSlotsConfigured, firstComposerModel, getChat, isTurnRunning, projectNativePoseMessages, readDispatchJobStatuses, readSettingsRecord, turnFailure, withUserPage } from "@/src/server";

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
	const record = readSettingsRecord();
	const inFlight = isTurnRunning(chat.id);
	const seedJson = serializeSessionSeed({
		// Same projection and JSON representation as GET /api/chats/[id].
		messages: projectNativePoseMessages(chat, inFlight),
		jobs: readDispatchJobStatuses(chat.id),
		modelDisplay: firstComposerModel(record?.models, chat.settings),
	});
	return (
		<ChatFromSeed
			key={chat.id}
			chatId={chat.id}
			title={chat.title}
			kind={chat.kind ?? "teach"}
			seedJson={seedJson}
			initialError={turnFailure(chat.id)}
			initialConfigured={effectiveSlotsConfigured()}
			initialPrompt={prompt}
			// A teacher turn that outlived its client: the remounted view must
			// attach (busy shimmer + poll), never resurrect the stale record.
			initiallyInFlight={inFlight}
			initiallyCompacting={compactionInFlight(chat.id)}
		/>
	);
});
