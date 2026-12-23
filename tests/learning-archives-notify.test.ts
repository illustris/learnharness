import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import React, { act, createElement as h } from "react";
import { parseHTML } from "linkedom";
import { runAs, scopedId } from "../src/core/user-context.ts";
import { subscribe } from "../src/core/event-bus.ts";
import { rememberTurnFailure, turnFailure } from "../src/server/turn-runs.ts";
import type { ArchiveKey } from "../src/core/learning-archives.ts";
import type { ServerEvent } from "../src/core/events.ts";
import type { GraphRenderSettings } from "../src/core/render-settings.ts";
import type { UserSettings } from "../src/core/settings.ts";
import type { ImportPlan } from "../src/server/learning-archives/planner.ts";
import type { NotifySource } from "../components/server-events.tsx";

const root = mkdtempSync(join(tmpdir(), "lh-archive-notify-"));
process.env.LH_DATA_DIR = root;
process.env.LH_AUTH_FILE = join(root, "auth.json");
writeFileSync(process.env.LH_AUTH_FILE, "{}");
process.env.LH_OIDC_ISSUER = "https://issuer.invalid/archives";
process.env.LH_OIDC_CLIENT_ID = "archive-tests";
delete process.env.LH_DESKTOP_SERVER;
delete process.env.LH_DESKTOP_API_SECRET;
after(() => rmSync(root, { recursive: true, force: true }));

// The extraction registry loads config at module evaluation. Keep the test
// workspace and auth file isolated before crossing that boundary.
const { extractionError } = await import("../src/agent/subagents/extraction.ts");
const { notifyImport } = await import("../src/server/learning-archives/notify.ts");
const alice = { sub: "alice" }, bob = { sub: "bob" };

function plan(): ImportPlan {
	return {
		review: { previewId: "preview", mode: "merge", canApply: true, canRestore: false,
			counts: {}, sessions: [], nodes: [], destinations: [], dependencies: [], omissions: [], warnings: [],
			prompts: [{ id: "segment", text: "private prompt", enabled: false }] },
		result: { sessionIds: ["chat_fork"], counts: {}, warnings: ["private title"], uncovered: [] },
		changes: ([
			{ kind: "chat", id: "chat_fork" }, { kind: "job", id: "job_new" }, { kind: "job", id: "job_orphan" },
			{ kind: "settings", id: "" }, { kind: "organization", id: "" },
		] satisfies ArchiveKey[]).map(entry => ({ ...entry, bytes: 10, sha256: "private digest", file: "private path" })),
		jobChatIds: new Set(["chat_fork", "chat_orphan"]),
		sections: ["appearance", "models", "appearance"], policy: { hash: "", decisions: [] }, destinationHash: "destination",
	};
}

test("a second Next bundle hears only its own destination changes, with old failures already cleared", async t => {
	// Force a second module instance, as in separately compiled Next routes.
	const otherBundle: { subscribe: typeof subscribe } = await import(new URL("../src/core/event-bus.ts?duplicate", import.meta.url).href);
	assert.notEqual(otherBundle.subscribe, subscribe);
	const received: ServerEvent[] = [], foreign: ServerEvent[] = [], unscoped: ServerEvent[] = [];
	const observedFailures: unknown[] = [];
	// The failure writer is private to the real extraction pipeline. Seed its
	// process registry directly so this test never starts model work.
	const registry = globalThis as typeof globalThis & { __lhExtractionErrors?: Map<string, string> };
	const errors = registry.__lhExtractionErrors ??= new Map();
	for (const user of [alice, bob]) runAs(user, () => {
		for (const id of ["chat_fork", "chat_untouched"]) {
			rememberTurnFailure(id, "previous turn");
			errors.set(scopedId(id), "previous extraction");
		}
	});
	t.after(runAs(alice, () => otherBundle.subscribe(event => {
		received.push(event);
		observedFailures.push([turnFailure("chat_fork"), extractionError("chat_fork")]);
	})));
	t.after(runAs(bob, () => subscribe(event => foreign.push(event))));
	t.after(subscribe(event => unscoped.push(event)));
	assert.throws(() => notifyImport(plan()), /No user scope/);
	runAs(alice, () => notifyImport(plan()));
	assert.deepEqual(received, [
		{ type: "chats-changed" }, { type: "sources-changed" },
		{ type: "record-changed", chatId: "chat_fork" }, { type: "side-chats-changed", chatId: "chat_fork" },
		{ type: "jobs-changed", chatId: "chat_fork" }, { type: "jobs-changed", chatId: "chat_orphan" },
		{ type: "workspace-imported", sections: ["appearance", "models"] },
	]);
	for (const pair of observedFailures) assert.deepEqual(pair, [undefined, null]);
	assert.deepEqual(foreign, []);
	assert.deepEqual(unscoped, []);
	for (const [user, id] of [[alice, "chat_untouched"], [bob, "chat_fork"]] as const) runAs(user, () => {
		assert.equal(turnFailure(id), "previous turn");
		assert.equal(extractionError(id), "previous extraction");
	});
});

test("skipped records do not notify; preference-only commits announce no unrelated data", t => {
	const received: ServerEvent[] = [];
	t.after(runAs(alice, () => subscribe(event => received.push(event))));
	const change = plan();
	change.changes = change.changes.filter(record => record.kind === "settings");
	change.jobChatIds.clear();
	change.result.sessionIds = [];
	runAs(alice, () => {
		notifyImport({ ...change, changes: [] });
		notifyImport(change);
	});
	assert.deepEqual(received, [{ type: "workspace-imported", sections: ["appearance", "models"] }]);
});

test("a graph-only sync publishes a content-free import marker only to the destination", t => {
	const received: ServerEvent[] = [], foreign: ServerEvent[] = [];
	t.after(runAs(alice, () => subscribe(event => received.push(event))));
	t.after(runAs(bob, () => subscribe(event => foreign.push(event))));
	const change = plan();
	change.changes = change.changes.filter(record => record.kind === "organization");
	change.jobChatIds.clear();
	change.result.sessionIds = [];
	change.sections = [];
	runAs(alice, () => notifyImport(change, "private-peer"));
	assert.deepEqual(received, [{ type: "sources-changed" }, { type: "workspace-imported", sections: [], sync: true }]);
	assert.deepEqual(foreign, []);
});
test("an import supersedes old GETs, queued saves and delayed ACKs without remounting a dirty Settings field", async t => {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	// Load the browser barrel only after isolated config has been installed.
	const { DEFAULT_THEME, DEFAULT_RENDER_SETTINGS } = await import("../src/core/index.ts");
	const custom = { ...DEFAULT_THEME, builtin: false, id: "paper", name: "Paper", mode: "light" };
	let settings: UserSettings = { version: 1, appearance: { proseFontSize: 12 } };
	const oldThemes = Promise.withResolvers<Response>(), save = Promise.withResolvers<Response>();
	const oldRender = Promise.withResolvers<Response>(), importedRender = Promise.withResolvers<Response>();
	const oldNames = Promise.withResolvers<Response>();
	let graphReads = 0;
	let nodeName = "New name";
	let themes = oldThemes.promise, render = oldRender.promise;
	const writes: string[] = [], rendered: GraphRenderSettings[] = [];
	const request = async (input: unknown, init?: RequestInit) => {
		const url = String(input);
		if (init?.method === "PUT") {
			writes.push(url);
			if (url === "/api/settings/appearance") return save.promise;
			rendered.push(JSON.parse(String(init.body)));
			return Response.json(rendered.at(-1));
		}
		if (url === "/api/settings") return Response.json({ settings });
		if (url === "/api/graph") {
			if (++graphReads === 1) return oldNames.promise;
			return Response.json({ nodes: [{ id: "n_one", name: nodeName }] });
		}
		if (url === "/api/themes") return themes;
		if (url === "/api/graph/render-settings") return render;
		throw new Error(`Unexpected request: ${url}`);
	};
	const globals = {
		innerWidth: 1024,
		React, window: dom.window, document: dom.document, self: dom.window, Element: dom.window.Element,
		HTMLElement: dom.window.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement,
		Node: dom.window.Node, CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true, fetch: request,
	};
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, globals);
	t.after(() => {
		for (const [key, previous] of saved) {
			if (previous) Object.defineProperty(globalThis, key, previous);
			else Reflect.deleteProperty(globalThis, key);
		}
	});
	// React DOM and the component tree must initialize against the fixture DOM.
	const { ServerEventsProvider, useServerEvent } = await import("../components/server-events.tsx");
	const { useGraphRenderSettings } = await import("../components/graph-render-settings.ts");
	const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
	const { AppearanceProvider, useAppearance } = await import("../components/settings/appearance.tsx");
	const { SettingsDialogBody } = await import("../components/settings/settings-dialog.tsx");
	const { onSettingsSaved } = await import("../components/settings-signal.ts");
	const { ConcludeCard } = await import("../components/practice-cards.tsx");
	const { createRoot } = await import("react-dom/client");
	const container = dom.document.getElementById("root")!;
	const app = createRoot(container);
	const signals: string[] = [];
	const off = onSettingsSaved(name => signals.push(name));
	const callbacks = new Map<string, (data: string) => void>();
	let reconnect!: () => void;
	const connect = (): NotifySource => ({ close() {}, onOpen(cb) { reconnect = cb; }, onEvent(name, cb) { callbacks.set(name, cb); } });
	const imported = () => callbacks.get("workspace-imported")!(JSON.stringify({ sections: ["appearance", "models"] }));
	let edit!: (update: (value: GraphRenderSettings) => GraphRenderSettings) => void;
	let graph!: GraphRenderSettings, activeTheme = "";
	let lastImport: unknown;
	function Probe() {
		useServerEvent("workspace-imported", payload => { lastImport = payload; });
		activeTheme = useAppearance().activeTheme.id;
		const state = useGraphRenderSettings();
		graph = state.settings;
		edit = state.changeSettings;
		return h(React.Fragment, null,
			h(SettingsDialogBody, { initialSection: "appearance", onClose() {} }),
			h(ConcludeCard, { part: {
				type: "tool-conclude", state: "input-available", toolCallId: "conclude",
				input: { outcome: "solved" }, problemInput: { target: ["n_one"] },
			} }));
	}
	t.mock.timers.enable({ apis: ["setTimeout"] });
	try {
		await act(async () => app.render(h(ServerEventsProvider, { connect, children: h(InteractionLayersProvider, {
			children: h(AppearanceProvider, { initialAppearance: settings.appearance, initialTheme: DEFAULT_THEME, children: h(Probe) }),
		}) })));
		const field = () => container.querySelector<HTMLInputElement>('[data-testid="input-prose-size"]')!;
		const input = field();
		assert.equal(input.value, "12");
		await act(async () => {
			input.value = "19";
			input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
			edit(value => ({ ...value, clusterLabels: false }));
		});
		for (const label of ["Why explanations", "Your thinking"]) {
			await act(async () => container.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`)!.click());
		}
		assert.deepEqual(writes, ["/api/settings/appearance"]);
		settings = { version: 1, appearance: { proseFontSize: 21, theme: custom.id } };
		themes = Promise.resolve(Response.json({ themes: [DEFAULT_THEME, custom] }));
		render = importedRender.promise;
		const toggle = container.querySelector<HTMLButtonElement>('[data-testid="metadata-toggle"]')!;
		await act(async () => toggle.click());
		assert.equal(graphReads, 1);
		await act(async () => imported());
		assert.deepEqual(signals, ["appearance", "models"]);
		await act(async () => {
			oldNames.resolve(Response.json({ nodes: [{ id: "n_one", name: "Old name" }] }));
			oldThemes.resolve(Response.json({ themes: [DEFAULT_THEME] }));
			oldRender.resolve(Response.json({ ...DEFAULT_RENDER_SETTINGS, clusterLabels: false }));
			save.resolve(Response.json({ settings: { version: 1, appearance: { proseFontSize: 13 } } }));
			importedRender.resolve(Response.json({ ...DEFAULT_RENDER_SETTINGS, clusterLabels: true }));
		});
		await act(async () => t.mock.timers.tick(500));
		assert.equal(field(), input);
		assert.equal(input.value, "19");
		assert.equal(activeTheme, custom.id);
		assert.match(dom.document.querySelector('[data-testid="metadata-box"]')!.textContent ?? "", /New name/);
		await act(async () => toggle.click());
		await act(async () => toggle.click());
		assert.equal(graphReads, 2, "the fresh graph is shared on reopen");
		await act(async () => toggle.click());
		assert.equal(dom.document.documentElement.style.getPropertyValue("--lh-prose-size"), "21px");
		assert.equal(graph.clusterLabels, true);
		assert.deepEqual(writes, ["/api/settings/appearance"]);

		// A scheduled slider PUT must be cancelled synchronously, before the new GET finishes.
		await act(async () => edit(value => ({ ...value, clusterLabels: false })));
		const fresh = Promise.withResolvers<Response>();
		render = fresh.promise;
		themes = Promise.resolve(Response.json({ themes: [DEFAULT_THEME, custom] }));
		await act(async () => { imported(); t.mock.timers.tick(500); });
		assert.equal(rendered.length, 0);
		// A post-notification edit survives but composes on the imported record.
		await act(async () => edit(value => ({ ...value, regions: { ...value.regions, enabled: false } })));
		await act(async () => fresh.resolve(Response.json({ ...DEFAULT_RENDER_SETTINGS, clusterLabels: true })));
		await act(async () => t.mock.timers.tick(500));
		assert.deepEqual(rendered.map(value => [value.clusterLabels, value.regions.enabled]), [[true, false]]);

		settings = { version: 1, appearance: { proseFontSize: 18 } };
		themes = Promise.resolve(Response.json({ themes: [DEFAULT_THEME] }));
		render = Promise.resolve(Response.json(DEFAULT_RENDER_SETTINGS));
		await act(async () => reconnect());
		assert.equal(activeTheme, DEFAULT_THEME.id);
		assert.equal(dom.document.documentElement.style.getPropertyValue("--lh-prose-size"), "18px");
		assert.equal(field(), input);
		assert.equal(input.value, "19");
		settings = { version: 1, appearance: { proseFontSize: 15 } };
		themes = Promise.resolve(Response.json({ themes: [DEFAULT_THEME] }));
		render = Promise.resolve(Response.json(DEFAULT_RENDER_SETTINGS));
		const refresh = [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Refresh");
		assert.ok(refresh);
		const notice = () => container.textContent?.includes("Workspace imported.");
		assert.equal(notice(), true);
		await act(async () => refresh.click());
		assert.equal(dom.document.documentElement.style.getPropertyValue("--lh-prose-size"), "15px");
		assert.equal(field(), input);
		assert.equal(input.value, "19");
		assert.equal(notice(), false);

		// A graph-only publication has no settings sections or chat events. An
		// already-open consumer must still drop cached names and read the new graph.
		await act(async () => toggle.click());
		const metadata = () => dom.document.querySelector('[data-testid="metadata-box"]')!.textContent ?? "";
		assert.match(metadata(), /New name/);
		nodeName = "Synced name";
		const publish = (sync: unknown) => callbacks.get("workspace-imported")!(JSON.stringify({ sections: ["unknown"], sync, sourcePeerId: "private" }));
		await act(async () => publish(true));
		assert.deepEqual(lastImport, { sections: [], sync: true });
		assert.match(metadata(), /Synced name/);
		assert.equal(notice(), false);
		await act(async () => toggle.click());
		await act(async () => publish("true"));
		assert.deepEqual(lastImport, { sections: [] });
		assert.equal(notice(), true, "only literal true suppresses the import notice");
		const dismiss = [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Dismiss");
		assert.ok(dismiss);
		await act(async () => dismiss.click());
		assert.equal(notice(), false);
	} finally {
		off();
		await act(async () => app.unmount());
	}
});
