import { Home } from "@/components/home";
import { ComposerModelDisplay } from "@/components/model-picker";
import { firstComposerModel, inferenceSettings, withUserPage } from "@/src/server";
import { resolveSettings, slotsConfigured } from "@/src/core";

// Dynamic: the configured state is server-rendered into the page (the
// setup CTA's truth on the first frame), and every navigation re-reads
// the record (dynamic routes aren't cached client-side).
export const dynamic = "force-dynamic";

// The settings record is read server-side, inside the request's user scope
// (hosted mode: per-user data root).
export default withUserPage(function HomePage() {
	// The first paint and setup gate share the same operator-aware snapshot.
	const { record } = inferenceSettings();
	// GRAPH RENDERING (owner, 2026-10-06): off = the home's main view is
	// the chains view. Resolved through the one core resolver (missing
	// section / absent key → factory default on); re-read per navigation.
	const rendering = resolveSettings(record ?? null).graph.rendering;
	return (
		<ComposerModelDisplay seed={firstComposerModel(record?.models)}>
			<Home initialConfigured={slotsConfigured(record?.models)} rendering={rendering} />
		</ComposerModelDisplay>
	);
});
