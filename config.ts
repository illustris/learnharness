import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scopedUser, userDirectoryName, type RequestUser } from "./src/core/user-context.ts";

/** Repository root (this file is at <root>/config.ts). */
export const ROOT = path.dirname(fileURLToPath(import.meta.url));

/**
 * THE data-location seam (the Electron contract, 2026-09-17): LH_DATA_DIR
 * relocates every MUTABLE record — chat sessions, graph ledgers, the
 * embedding model cache — when set. The desktop shell points it at
 * userData so nothing is written inside the read-only .app bundle
 * (macOS translocation guarantees the bundle is read-only anyway).
 * Unset (plain web dev / repo work) it resolves to the repo's data/,
 * byte-for-byte as before. Read-only assets (prompts) stay ROOT-anchored
 * on purpose: they ship inside the app bundle by design.
 */
// Mutable runtime paths are not deployment assets. Turbopack analyzes each
// path-producing call independently, so derived paths need their own opt-out.
// Keep ROOT/teacherPrompt traceable: read-only shipped assets still belong.
const DATA_ROOT = process.env.LH_DATA_DIR
	? path.resolve(/* turbopackIgnore: true */ process.env.LH_DATA_DIR)
	: path.join(/* turbopackIgnore: true */ ROOT, "data");

/**
 * PER-USER DATA ROOTS (hosted multi-user wave). In hosted mode one process
 * serves many users, so every per-user record — chats, graph ledgers,
 * settings, auth.json, themes, prompt overrides, debug artifacts — lives
 * under <DATA_ROOT>/users/<sub>/, laid out EXACTLY like the single-user data
 * dir it replaces. Process-wide, operator-owned files (users/ itself, the
 * model-catalog overlay, operator-models.json) stay directly under DATA_ROOT.
 *
 * The user comes from the request scope (core/user-context.ts). With no
 * user in scope — desktop, plain dev, tests, boot — the root IS DATA_ROOT:
 * today's paths, byte-for-byte. Nothing is cached: each call resolves the
 * current scope, so one process can serve users concurrently.
 */

export function dataRoot(): string {
	const user = scopedUser();
	return user ? path.join(/* turbopackIgnore: true */ DATA_ROOT, "users", userDirectoryName(user.sub)) : DATA_ROOT;
}

/** The directory holding every user's root. */
export function usersDir(): string {
	return path.join(/* turbopackIgnore: true */ DATA_ROOT, "users");
}

export function hostedSessionsDir(): string {
	return path.join(/* turbopackIgnore: true */ DATA_ROOT, ".hosted-sessions");
}

/**
 * Every per-user path, resolved for the current scope.
 *
 * In hosted mode this also LAZILY CREATES the user's root, at mode 0700, the
 * first time it is needed. It must happen HERE and not by passing `mode` to
 * the stores' own `mkdirSync(…, { recursive: true })`: Node applies `mode` only
 * to the leaf a call creates and ignores it for intermediates, so a nested
 * `mkdir(<root>/chats)` would silently create `<root>` world-readable. Every
 * user's records sit side by side under users/, so the root's mode is part of
 * isolation. On a read of an absent root this is one lstat and nothing else.
 */

/** Every per-user path. `data` is the user's root itself. */
export interface UserPaths {
	data: string;
	/** Chat sessions (AI SDK UIMessage transcripts, one JSON file per chat). */
	chats: string;
	graph: string;
	/** Debug artifacts (env-gated). */
	debug: string;
	settings: string;
	authFile: string;
	themes: string;
	prompts: string;
	jobs: string;
}
export function userPaths(root: string = dataRoot()): UserPaths {
	if (root !== DATA_ROOT) ensureUserRoot(root);
	return userPathsIn(root);
}

/** The per-user paths under an already-resolved root (pure). */
function userPathsIn(root: string): UserPaths {
	return {
		data: root,
		/** Chat sessions (AI SDK UIMessage transcripts, one JSON file per chat). */
		chats: path.join(/* turbopackIgnore: true */ root, "chats"),
		graph: path.join(/* turbopackIgnore: true */ root, "graph"),
		/** Debug artifacts (env-gated): data/debug/provider-events/<chatId>.jsonl
		 * raw provider stream recordings (src/agent/provider-events.ts). */
		debug: path.join(/* turbopackIgnore: true */ root, "debug"),
		settings: path.join(/* turbopackIgnore: true */ root, "settings.json"),
		/** In hosted mode auth.json is ALWAYS under the user's root — the
		 *  default (repo-root auth.json) would otherwise be one shared file. */
		authFile: scopedUser()
			? path.join(/* turbopackIgnore: true */ root, "auth.json")
			: process.env.LH_AUTH_FILE
				? path.resolve(/* turbopackIgnore: true */ process.env.LH_AUTH_FILE)
				: path.join(/* turbopackIgnore: true */ ROOT, "auth.json"),
		themes: path.join(/* turbopackIgnore: true */ root, "themes"),
		prompts: path.join(/* turbopackIgnore: true */ root, "prompts"),
		jobs: path.join(/* turbopackIgnore: true */ root, "jobs"),
	};
}

/** Create a user's root at 0700 if it is missing. `recursive` is needed for
 *  users/ itself; the LEAF gets the mode, and users/ is created 0700 too by
 *  creating it explicitly first so neither is ever world-readable. A race
 *  between two requests of the same user is fine — both want the same thing. */
function ensureUserRoot(root: string): void {
	try {
		fsSync.lstatSync(/* turbopackIgnore: true */ root);
		return; // already there — nothing to do on the common path
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") return; // unreadable etc.: let the real open report it
	}
	const parent = path.dirname(root);
	try {
		fsSync.mkdirSync(/* turbopackIgnore: true */ parent, { recursive: true, mode: 0o700 });
	} catch { /* exists, or a sibling request made it — either way fine */ }
	try {
		fsSync.mkdirSync(/* turbopackIgnore: true */ root, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
}

/** The process-wide paths. `data` is DATA_ROOT itself — NOT per user; use
 *  userPaths().data for anything that is a user's record. `root` and
 *  `teacherPrompt` are read-only shipped assets. */
export const PATHS = {
	root: ROOT,
	/** Teacher system prompt — the agent's instructions (src/agent/). */
	teacherPrompt: path.join(ROOT, "src", "agent", "system-prompt.md"),
	/** The PROCESS-WIDE data root (users/, operator files). Per-user records
	 *  resolve through userPaths(). */
	data: DATA_ROOT,
} as const;

// ─── Models ────────────────────────────────────────────────────────────────
// BYOK ALL THE WAY DOWN (owner, 2026-09-22): there are NO factory default
// models. Every engine resolves from the user's model slots (settings.json
// models section: strong/cheap/vision) over per-role/ChatSettings overrides,
// and a chain that ends empty REFUSES honestly (503 models_not_configured).
// .env stays for secrets (API keys) only. What remains here are ENGINE
// CONSTRUCTION FACTS: the thinking-level scale and the default order.

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** Every agent role in the app. The conversation pair (prober/teacher)
 *  resolves chat.model → strong slot; background roles resolve their own
 *  override → tier slot (core/settings-resolution.ts ROLE_SLOT). */
export type ModelRole =
	| "prober"
	| "teacher"
	| "researcher"
	| "demoBuilder"
	| "visualMaker"
	| "pdfReader"
	| "extractor"
	| "auditor"
	| "sideQuestion";

/**
 * The LIVE graph store (src/store/graph.ts) — owned by the app's extraction
 * pipeline. Line shapes: src/core/contracts.ts. CHAINS ARE THE STORED
 * TRUTH (owner, 2026-09-30): edges are a derived view, never stored.
 * Resolved per call for the current user's root (userPaths()).
 */
export function ledgerFiles(root: string = dataRoot()) {
	const graph = path.join(/* turbopackIgnore: true */ root, "graph");
	return {
		nodes: path.join(/* turbopackIgnore: true */ graph, "nodes.jsonl"),
		chains: path.join(/* turbopackIgnore: true */ graph, "chains.jsonl"),
		sessions: path.join(/* turbopackIgnore: true */ graph, "sessions.jsonl"),
		/** Per-message extraction coverage (contracts/graph.ts CoverageEntry;
		 *  the checkpoint's replacement for chat extractions — notes keep
		 *  sessions.jsonl, whole-file as they are). */
		coverage: path.join(/* turbopackIgnore: true */ graph, "coverage.jsonl"),
	} as const;
}

/**
 * Notes-import bookkeeping (NOT a ledger): one JSON map, src-id → NotesSource
 * record (contracts/graph.ts) — the file path + import time + the run's usage
 * log. Read-modify-write like a chat file, not append-only like the ledgers.
 */
export function sourcesFile(root: string = dataRoot()): string {
	return path.join(/* turbopackIgnore: true */ root, "graph", "sources.json");
}
/** Presentation-only source names/folder placement; never extraction identity. */
export function sourceOrganizationFile(root: string = dataRoot()): string {
	return path.join(/* turbopackIgnore: true */ root, "graph", "source-organization.json");
}
/** The layout ledger (read-modify-write like sources.json): nodeId →
 *  {x,y} resting positions from the incremental settle (core/layout.ts).
 *  Carries an updatedAt stamp for future live-physics conflict handling. */
export function positionsFile(root: string = dataRoot()): string {
	return path.join(/* turbopackIgnore: true */ root, "graph", "positions.json");
}

/**
 * Graph render settings (the settings-panel controls): one small JSON blob,
 * read-modify-write. Shared shape/sanitizer: src/core/render-settings.ts.
 */
export function renderSettingsFile(root: string = dataRoot()): string {
	return path.join(/* turbopackIgnore: true */ root, "graph", "render-settings.json");
}

/** The graph-family FORMAT STAMP sidecar (schema-versioning wave,
 *  2026-10-10): one version for the whole family — the four JSONL ledgers,
 *  sources.json, render-settings.json. LAZY v1: absent = v1; the first
 *  graph-family write creates it. positions.json is REBUILDABLE and rides
 *  along unversioned by design (owner ruling). */
export function graphFormatFile(root: string = dataRoot()): string {
	return path.join(/* turbopackIgnore: true */ root, "graph", "format.json");
}

/**
 * THE USER SETTINGS RECORD (settings-storage wave, 2026-09-19): one
 * versioned, DELTA-shaped JSON blob at the data-dir seam holding every
 * non-secret product preference — general, agent (background
 * model/thinking overrides + tool toggles + prompt-override switches),
 * appearance, graph. Explicit user choices only: ABSENT keys resolve to the
 * factory defaults compiled into src/core/settings.ts (FACTORY_SETTINGS), so
 * a software update that adds a knob (new tool, new role, new appearance
 * field) needs no migration — old records simply lack the new keys. The
 * version field is a PRIVATE schema counter for breaking shape changes
 * only (field renamed/meaning changed), unrelated to the app release
 * version. Secrets (API keys, login tokens) NEVER live here — auth.json /
 * .env.local keep that role. (The `chat` default-settings section died
 * with per-session models, owner 2026-09-28 — sessions own their model
 * from birth, stamped from the strong slot.)
 */
export function settingsFile(root: string = dataRoot()): string {
	return path.join(/* turbopackIgnore: true */ root, "settings.json");
}

/**
 * User prompt-override files (settings-storage wave, 2026-09-19): the
 * per-segment system-prompt overrides mirroring the SOURCE layout
 * (src/agent/prompts/) — the shared base as prompts/system-prompt.md,
 * fragments as prompts/teacher/<file> / prompts/prober/<file>. File
 * PRESENCE alone is not the override: settings.json's agent.prompts map
 * (segmentPath → boolean) is the explicit switch, so a user can keep a
 * customized file on disk but run the source default to compare. The
 * segment list itself is ALWAYS derived from source at runtime (the
 * loader in src/store/prompt-overrides.ts) — code updates that add,
 * remove, or reorder fragments adapt automatically; an override keyed to
 * a vanished segment stops composing but stays on disk.
 */
export function promptsOverrideDir(root: string = dataRoot()): string {
	return path.join(/* turbopackIgnore: true */ root, "prompts");
}

/**
 * Imported custom themes (theme wave, 2026-11-04): one `<id>.json` per
 * theme (core/themes.ts ThemeFile shape), written by POST /api/themes and
 * listed beside the built-in presets. The settings record names the
 * active one by id (appearance.theme).
 */
export function themesDir(root: string = dataRoot()): string {
	return path.join(/* turbopackIgnore: true */ root, "themes");
}

/** Explicitly downloaded speech models; never packaged with the app. */
export function dictationModelsDir(): string {
	return path.join(/* turbopackIgnore: true */ userPaths().data, "dictation", "models");
}

/**
 * THE AUTH/KEY STORE (auth-keys wave, 2026-09-19): BYOK provider keys in a
 * flat {VAR: value} JSON map — the SAME file the Electron app has always
 * hand-edited (owner decision: option A, zero migration). Desktop main.cjs
 * passes LH_AUTH_FILE pointing at userData/auth.json (mode 0600); in dev
 * (no Electron) the default is the repo-root auth.json (gitignored, same
 * pattern as .env.local — a worktree may symlink it to the master copy).
 * The SERVER reads/writes this file directly at call time (no restart to
 * change a key); it reflects the values into process.env at boot with
 * FILL-GAP precedence — real environment variables (incl. .env.local in
 * dev) always win (src/server/keys.ts). Hand-edits still work: the file is
 * re-read from disk on every API access. Secrets NEVER go in settings.json
 * — this file keeps that role, alongside .env.local.
 *
 * HOSTED MODE: always <user root>/auth.json, one per user — a user's keys
 * are theirs alone and must never be read from a shared location.
 */
export function authFile(): string {
	return userPaths().authFile;
}

/**
 * A test seam for a per-user directory: `.current` may be redirected by a
 * test, exactly like the earlier module-load constant — but the DEFAULT is
 * resolved on every READ, not frozen at load. A load-time constant is pinned
 * to whatever root existed when the module was first imported (before a test
 * sets LH_DATA_DIR; in hosted mode, one user's root for everyone).
 *
 * `directory` is a function the CALLER supplies, so its `path.join` stays in
 * the caller's module where Turbopack can see the opt-out (the runtime
 * path-tracing guard pins each producer to its own file).
 */
export function userDirSeam(directory: () => string): { current: string } {
	let override: string | undefined;
	return {
		get current(): string {
			return override ?? directory();
		},
		set current(value: string) {
			override = value;
		},
	};
}
