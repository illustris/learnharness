import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { UserSettings } from "../src/core/settings.ts";
import { DEFAULT_THEME } from "../src/core/themes.ts";
import { ArchiveError, MiB, stage, text, type StagedRecord } from "../src/store/learning-archives/records.ts";
import { json } from "../src/store/learning-archives/json.ts";

const dir = await mkdtemp(join(tmpdir(), "lh-archive-preferences-"));
after(() => rm(dir, { recursive: true, force: true }));
process.env.LH_DATA_DIR = dir;
process.env.LH_AUTH_FILE = join(dir, "auth.json");
await writeFile(process.env.LH_AUTH_FILE, "{}");
delete process.env.LH_OIDC_ISSUER;
process.env.LH_DEFAULT_QUIZZING = "free";
// Static imports would initialize the model catalog before the isolated paths are set.
const { portablePreferences, planPreferences } = await import("../src/server/learning-archives/preferences.ts");

function settings(fields: Record<string, unknown>, indent?: number) {
	return stage(dir, "settings", "", JSON.stringify({ version: 1, ...fields }, null, indent));
}

async function plan(incoming: StagedRecord[], local: StagedRecord[] = [], mode: "restore" | "merge" = "restore", enablePrompts = false) {
	const warnings: string[] = [];
	const result = await planPreferences({ incoming, local, mode, enablePrompts, warnings, dir });
	const record = result.changes.find(r => r.kind === "settings");
	return { ...result, warnings, saved: record && await json<UserSettings>(record) };
}

const base = "system-prompt.md", shared = "shared/10-voice.md";
const custom = { model: { provider: "custom", id: "PRIVATE_model" } };
const claude = { model: { provider: "claude-code", id: "PRIVATE_session" } };
const theme = { name: "Green", mode: "dark", colors: DEFAULT_THEME.colors };
const drawing = { revision: 4, darkInkColor: "#ffffff", lightInkColor: "#112233", imageScale: 25 };
const rich = { version: 1, revision: 9, chemicalStructures: true, musicalNotation: false, technicalDiagrams: false };

test("workspace export projects only stored portable deltas, never provider or effective defaults", async () => {
	const portable = {
		appearance: { theme: "green", background: null, mdRendering: { headingWeight: 600 } },
		graph: { enabled: false, rendering: true }, compaction: { thresholdTokens: 48000 }, dictation: { language: "en" },
		models: { strong: { model: { provider: "openai", id: "example" }, cacheRetention: "short" } },
		agent: { tools: { research: false }, search: { engine: "brave" }, graphTools: { enabled: false },
			prompts: { [base]: false, [shared]: true }, models: { auditor: { thinkingLevel: "medium" } } },
	};
	const source = await settings({ ...portable, general: { autoUpdate: false }, claudeCode: { enabled: true },
		dictation: { language: "en", engine: "custom", customBaseUrl: "https://PRIVATE.example", customModel: "PRIVATE_voice" },
		customProvider: { baseUrl: "PRIVATE_endpoint" }, foreign: "PRIVATE_top",
		appearance: { ...portable.appearance, extra: "PRIVATE_color" },
		models: { ...portable.models, cheap: custom, vision: claude },
		agent: { ...portable.agent, workerRequestConcurrency: 123, fileAccess: { restricted: true, folders: ["~/PRIVATE_home"] },
			models: { ...portable.agent.models, researcher: custom }, extra: "PRIVATE_agent",
			prompts: { ...portable.agent.prompts, "practice/00-base.md": true } },
	});
	const warnings: string[] = [];
	const records = await portablePreferences([
		source, await stage(dir, "theme", "green", JSON.stringify({ ...theme, debug: "PRIVATE_theme" })),
		await stage(dir, "prompt", base, ""), await stage(dir, "prompt", shared, "line\r\n"),
		await stage(dir, "prompt", "shared/99-gone.md", "PRIVATE_obsolete"),
		await stage(dir, "chat", "chat1", "PRIVATE_chat"), await stage(dir, "flashcards", "", "PRIVATE_decks"),
		await stage(dir, "render", "", "PRIVATE_render"),
	], dir, warnings);
	assert.deepEqual(records.map(r => r.kind).sort(), ["prompt", "prompt", "settings", "theme"]);
	assert.deepEqual(await json(records.find(r => r.kind === "settings")!), { version: 1, ...portable });
	assert.deepEqual(await json(records.find(r => r.kind === "theme")!), theme);
	assert.equal(await text(records.find(r => r.id === base)!), "");
	assert.equal(await text(records.find(r => r.id === shared)!), "line\r\n");
	assert.match(warnings.join(" "), /obsolete/);
	assert.doesNotMatch([...await Promise.all(records.map(text)), ...warnings].join(""), /PRIVATE_/);
	assert.match(await text(source), /PRIVATE_home/);
});

test("restore preserves protected raw settings, clears absent portable keys and distinguishes explicit false from inherited explain", async () => {
	const protectedFields = { version: 1, general: { autoUpdate: false }, claudeCode: { enabled: true },
		customProvider: { baseUrl: "https://example.invalid", credentialBindingId: "a".repeat(32) }, future: { keep: 1 } };
	const agent = { workerRequestConcurrency: 2, fileAccess: { restricted: true, folders: ["~/notes", "~/notes"] }, future: "keep" };
	const local = await settings({ ...protectedFields, appearance: { proseFontSize: 18 }, agent: { ...agent, tools: { demo: false } } });
	const incoming = await settings({ agent: { tools: { explain: false } } });
	const restored = await plan([incoming], [local]);
	assert.deepEqual(restored.saved, { ...protectedFields, agent: { ...agent, tools: { explain: false } } });
	assert.deepEqual(restored.sections.sort(), ["agent", "appearance"]);
	const inherited = await plan([await settings({})], restored.changes);
	assert.deepEqual(inherited.saved, { ...protectedFields, agent });
	assert.deepEqual((await plan([], [local])).changes, []);
});

test("recursive merge retains false and null leaves, fills siblings and never rewrites equivalent JSON", async () => {
	const local = await settings({ appearance: { background: null, mdRendering: { boldColor: "#abc" } },
		agent: { tools: { explain: false }, graphTools: { enabled: false } } }, 4);
	const incoming = await settings({ appearance: { background: "#eee", mdRendering: { boldColor: "#fff", italicColor: null } },
		agent: { tools: { explain: true, demo: false }, graphTools: { enabled: true } } });
	const merged = await plan([incoming], [local], "merge");
	assert.deepEqual(merged.saved, { version: 1, appearance: { background: null, mdRendering: { boldColor: "#abc", italicColor: null } },
		agent: { tools: { explain: false, demo: false }, graphTools: { enabled: false } } });
	const repeat = await plan([incoming], merged.changes, "merge");
	assert.deepEqual(repeat.changes, []);
	assert.deepEqual(repeat.sections, []);
	assert.ok(merged.saved);
	const reordered = await stage(dir, "settings", "", JSON.stringify({ agent: merged.saved.agent, appearance: merged.saved.appearance, version: 1 }, null, 2));
	assert.deepEqual((await plan(merged.changes, [reordered])).changes, []);
});

test("malformed destination policy is refused before a write, including raw agent errors and foreign absolute paths", async () => {
	const incoming = [await settings({ graph: { enabled: false } })];
	for (const agent of [null, [], "bad", { fileAccess: null }, { fileAccess: { restricted: 1 } },
		{ fileAccess: { folders: ["relative"] } }, { fileAccess: { restricted: true, extra: true } },
		{ fileAccess: { folders: [process.platform === "win32" ? "bad" : "C:\\notes"] } }]) {
		await assert.rejects(plan(incoming, [await settings({ agent })], "merge"), { status: 422 });
	}
	for (const raw of ["{", "[]", '{"version":1,"agent":{"fileAccess":null,"fileAccess":{}}}', '{"version":2}']) {
		await assert.rejects(plan(incoming, [await stage(dir, "settings", "", raw)]), ArchiveError);
	}
});

test("nonportable or invalid archive fields cannot bypass validation via existing merge choices", async () => {
	const local = [await settings({ appearance: { proseFontSize: 20 }, agent: { tools: { demo: false } } })];
	for (const fields of [{ version: 2 }, { extra: {} }, { general: {} }, { customProvider: {} }, { claudeCode: { enabled: true } },
		{ dictation: { engine: "custom", customBaseUrl: "https://private.example" } },
		{ agent: { fileAccess: { restricted: false } } }, { agent: { workerRequestConcurrency: 1 } }, { agent: { tools: { quiz: true } } },
		{ agent: { search: { engine: "brave", key: "private" } } }, { appearance: { proseFontSize: 80 } },
		{ agent: { prompts: { "teacher/../unknown.md": true } } }, { models: { cheap: { thinkingLevel: "max" } } },
		{ agent: { models: { researcher: { thinkingLevel: "wild" } } } }]) {
		await assert.rejects(plan([await settings(fields)], local, "merge"), { status: 422 });
	}
});

test("restoring language does not replace destination speech routing", async () => {
	const routing = { engine: "custom", customBaseUrl: "https://local.example", customModel: "local" };
	const { saved } = await plan([await settings({ dictation: { language: "en" } })],
		[await settings({ dictation: { ...routing, language: "fr" } })]);
	assert.deepEqual(saved?.dictation, { ...routing, language: "en" });
});

test("merge keeps complete local model choices together, even when the source carries additional pin fields", async () => {
	const local = await settings({ models: { cheap: custom }, agent: { models: { auditor: claude } } }, 2);
	const pin = { model: { provider: "different", id: "other" }, thinkingLevel: "max" };
	const incoming = await settings({ models: { cheap: { ...pin, cacheRetention: "long" } }, agent: { models: { auditor: pin } } });
	const merged = await plan([incoming], [local], "merge");
	assert.deepEqual(merged.changes, []);
	assert.deepEqual(merged.sections, []);
	assert.deepEqual((await plan([await settings({})], [local])).changes, []);
	const malformed = await settings({ agent: { models: { auditor: { thinkingLevel: "invalid" } } } });
	await assert.rejects(plan([await settings({ graph: { enabled: false } })], [malformed]), { status: 422 });
});

test("unavailable selections preserve matching destination slots and roles, and are omitted when absent", async () => {
	const old = { model: { provider: "old", id: "saved" }, thinkingLevel: "low" };
	const local = await settings({ models: { strong: old }, agent: { models: { auditor: old } } });
	const unavailable = { model: { provider: "unavailable", id: "new" }, thinkingLevel: "high" };
	const incoming = await settings({ models: { strong: unavailable, cheap: custom },
		agent: { models: { auditor: unavailable, visualMaker: claude }, tools: { research: false } } });
	const restored = await plan([incoming], [local]);
	assert.deepEqual(restored.saved, { version: 1, models: { strong: old }, agent: { models: { auditor: old }, tools: { research: false } } });
	assert.match(restored.warnings.join(" "), /unavailable|managed/i);
	assert.deepEqual((await plan([incoming], restored.changes)).changes, []);
});

test("review distinguishes requested switches from consent and clears an orphan ON even for empty text", async () => {
	const orphan = await settings({ agent: { prompts: { [base]: true } } });
	const incoming = [await settings({ agent: { prompts: { [base]: true, [shared]: false, "practice/00-base.md": true } } }),
		await stage(dir, "prompt", base, ""), await stage(dir, "prompt", shared, "disabled\r\n"),
		await stage(dir, "prompt", "shared/99-obsolete.md", "stale")];
	const off = await plan(incoming, [orphan], "merge");
	assert.deepEqual(off.prompts, [{ id: base, text: "", enabled: true }, { id: shared, text: "disabled\r\n", enabled: false }]);
	assert.deepEqual(off.saved?.agent?.prompts, { [base]: false, [shared]: false });
	assert.deepEqual(off.changes.filter(r => r.kind === "prompt").map(r => r.id), [base, shared]);
	assert.match(off.warnings.join(" "), /obsolete/);
	const on = await plan(incoming, [], "restore", true);
	assert.deepEqual(on.saved?.agent?.prompts, { [base]: true, [shared]: false });
	assert.deepEqual((await plan(incoming, on.changes)).changes, []);
});

test("prompt conflicts never replace local text or switches in merge; changed restore text requires fresh consent", async () => {
	const switched = await settings({ agent: { prompts: { [base]: true } } });
	const local = [switched, await stage(dir, "prompt", base, "mine")];
	const incoming = [switched, await stage(dir, "prompt", base, "theirs")];
	const merge = await plan(incoming, local, "merge", true);
	assert.deepEqual(merge.changes, []);
	assert.match(merge.warnings.join(" "), /destination prompt/);
	const restored = await plan(incoming, local);
	assert.equal(restored.saved?.agent?.prompts?.[base], false);
	assert.equal(await text(restored.changes.find(r => r.kind === "prompt")!), "theirs");
	await assert.rejects(plan([await stage(dir, "prompt", "../bad.md", "bad")]), { status: 422 });
	await assert.rejects(plan([await stage(dir, "prompt", base, Buffer.from([0xff]))]), { status: 422 });
	await assert.rejects(plan([await stage(dir, "prompt", base, "x".repeat(MiB + 1))]), { status: 413 });
});

test("theme collisions trim at the slug limit, map appearance, and reuse the prior import by content", async () => {
	const slug = "a".repeat(61) + "-bc", prefix = "a".repeat(61);
	const local = [await stage(dir, "theme", slug, JSON.stringify({ ...theme, name: "Local" })),
		await stage(dir, "theme", `${prefix}-2`, JSON.stringify({ ...theme, name: "Different" }))];
	const incoming = [await stage(dir, "theme", slug, JSON.stringify(theme)), await settings({ appearance: { theme: slug, background: null } })];
	const first = await plan(incoming, local);
	assert.deepEqual(first.saved?.appearance, { theme: `${prefix}-3`, background: null });
	assert.equal(first.changes.find(r => r.kind === "theme")?.id, `${prefix}-3`);
	assert.deepEqual((await plan(incoming, [...local, ...first.changes])).changes, []);
	const missing = await plan([await settings({ appearance: { theme: slug } })], local);
	assert.equal(missing.saved?.appearance?.theme, "default");
	assert.match(missing.warnings.join(" "), /unavailable/);
	await assert.rejects(plan([await stage(dir, "theme", "default", JSON.stringify(theme))]), { status: 422 });
	await assert.rejects(plan([await stage(dir, "theme", "green", JSON.stringify({ ...theme, colors: {} }))]), { status: 422 });
});

test("bundled settings are validated and normalized; merge fills only absent files and restore ignores formatting", async () => {
	const local = [await stage(dir, "drawing-pad", "", JSON.stringify({ ...drawing, imageScale: 75 }, null, 2))];
	const incoming = await portablePreferences([await stage(dir, "drawing-pad", "", JSON.stringify(drawing)),
		await stage(dir, "rich-code-blocks", "", JSON.stringify({ ...rich, inkColor: "PRIVATE_legacy" }))], dir, []);
	const merged = await plan(incoming, local, "merge");
	assert.deepEqual(merged.changes.map(r => r.kind), ["rich-code-blocks"]);
	assert.deepEqual(await json(merged.changes[0]!), rich);
	const restored = await plan(incoming, [...local, ...merged.changes]);
	assert.deepEqual(restored.changes.map(r => r.kind), ["drawing-pad"]);
	assert.deepEqual(await json(restored.changes[0]!), drawing);
	const equivalent = [await stage(dir, "drawing-pad", "", JSON.stringify({ ...drawing, darkInkColor: "#FFFFFF" }, null, 2)),
		await stage(dir, "rich-code-blocks", "", JSON.stringify(rich, null, 4))];
	assert.deepEqual((await plan(incoming, equivalent)).changes, []);
	await assert.rejects(plan([await stage(dir, "drawing-pad", "", JSON.stringify({ ...drawing, imageScale: 0 }))], local, "merge"), { status: 422 });
	await assert.rejects(plan([await stage(dir, "rich-code-blocks", "", JSON.stringify({ ...rich, version: 2 }))]), { status: 422 });
});
