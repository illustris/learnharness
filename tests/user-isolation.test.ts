/**
 * PER-USER ISOLATION (hosted multi-user wave) — the decisive proofs. Two
 * users in one process, against a temp LH_DATA_DIR. Everything a user owns
 * must be reachable only inside that user's scope.
 *
 * Run order matters: LH_DATA_DIR is set BEFORE any config-loading import.
 * Each `it` enters scopes with runAs — the same ALS the route wrappers enter.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { runAs, userDirectoryName } from "../src/core/user-context.ts";
import type * as Config from "../config.ts";
import type * as Chats from "../src/store/chats.ts";
import type * as Settings from "../src/store/settings.ts";
import type * as Events from "../src/core/event-bus.ts";
import type * as Liveness from "../src/server/turn-liveness.ts";

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "lh-isolation-"));
process.env.LH_DATA_DIR = DATA_DIR;
process.env.LH_AUTH_FILE = path.join(DATA_DIR, "auth.json");
delete process.env.LH_DESKTOP_SERVER;
delete process.env.LH_DESKTOP_API_SECRET;
// Per-user roots and registry keys exist ONLY in hosted mode (the same
// switch the proxy reads); this test is about that mode, so turn it on
// before any config-loading import.
process.env.LH_OIDC_ISSUER = "http://idp.example/realms/lh";
process.env.LH_OIDC_CLIENT_ID = "learnharness";

const U1 = { sub: "u1" };
const U2 = { sub: "u2" };

let config: typeof Config;
let chats: typeof Chats;
let settings: typeof Settings;
let events: typeof Events;
let liveness: typeof Liveness;
let jobStore: typeof import("../src/store/jobs.ts").jobStore;

before(async () => {
	config = await import("../config.ts");
	chats = await import("../src/store/chats.ts");
	settings = await import("../src/store/settings.ts");
	events = await import("../src/core/event-bus.ts");
	liveness = await import("../src/server/turn-liveness.ts");
	jobStore = (await import("../src/store/jobs.ts")).jobStore;
});
after(() => {
	fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

/** Blockingly run `fn` inside a user's scope (sync only — the stores are sync). */
const as = <T>(user: typeof U1, fn: () => T): T => runAs(user, fn);

describe("per-user data roots", () => {
	it("dataRoot() resolves to <data>/users/<sub> in a scope, and to DATA_ROOT outside one", () => {
		assert.equal(config.dataRoot(), DATA_DIR, "no scope = the single-user root, byte-for-byte");
		assert.equal(as(U1, () => config.dataRoot()), path.join(DATA_DIR, "users", "u1"));
		assert.equal(as(U2, () => config.dataRoot()), path.join(DATA_DIR, "users", "u2"));
	});

	it("removing a speech model cannot remove a different user's download", async () => {
		const { localSttRemoveResponse } = await import("../src/server/local-stt/http.ts");
		const { PARAKEET_V3 } = await import("../src/server/local-stt/model.ts");
		const folders = [U1, U2].map(user => path.join(as(user, config.dictationModelsDir), PARAKEET_V3.id));
		for (const folder of folders) fs.mkdirSync(folder, { recursive: true });
		await as(U1, localSttRemoveResponse);
		assert.equal(fs.existsSync(folders[0]!), false);
		assert.equal(fs.existsSync(folders[1]!), true);
		await as(U2, localSttRemoveResponse);
		assert.equal(fs.existsSync(folders[1]!), false);
	});

	it("settingsFile() differs between users and is <root>/users/<sub>/settings.json", () => {
		const f1 = as(U1, () => config.settingsFile());
		const f2 = as(U2, () => config.settingsFile());
		assert.equal(f1, path.join(DATA_DIR, "users", "u1", "settings.json"));
		assert.equal(f2, path.join(DATA_DIR, "users", "u2", "settings.json"));
		assert.notEqual(f1, f2);
	});

	it("authFile() is per user in a scope, honoring LH_AUTH_FILE outside one", () => {
		assert.equal(config.authFile(), path.join(DATA_DIR, "auth.json"), "outside a scope LH_AUTH_FILE wins");
		assert.equal(as(U1, () => config.authFile()), path.join(DATA_DIR, "users", "u1", "auth.json"));
	});

	it("a sub becomes a directory name only when it is plainly safe, never trusted", () => {
		assert.equal(userDirectoryName("b3f0-uuid_1"), "b3f0-uuid_1");
		assert.equal(userDirectoryName("../../etc"), "u_" + createHashish("../../etc"));
		assert.equal(userDirectoryName("a".repeat(129)), "u_" + createHashish("a".repeat(129)), "over-long is hashed");
	});
});

describe("chat store isolation", () => {
	it("a chat created by u1 is invisible to u2 and visible to u1", () => {
		const created = as(U1, () => chats.chatStore.createChat("u1 private session"));
		assert.equal(created.title, "u1 private session");
		const u2 = as(U2, () => chats.chatStore.listChats());
		assert.deepEqual(u2, [], "u2 sees nothing of u1");
		const u1 = as(U1, () => chats.chatStore.listChats());
		assert.equal(u1.length, 1);
		assert.equal(u1[0]?.id, created.id);
		assert.equal(as(U2, () => chats.chatStore.getChat(created.id)), null, "u2 cannot read u1's chat by id");
	});

	it("the same chat id cannot collide across users: each user's file is in their own directory", () => {
		const a = as(U1, () => chats.chatStore.createChat("same-id-test"));
		// Force u2 to use u1's exact id by writing a record directly into u2's store.
		const record = { ...a, title: "u2 copy" };
		const file = as(U2, () => path.join(config.userPaths().chats, `${a.id}.json`));
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, JSON.stringify(record));
		assert.equal(as(U1, () => chats.chatStore.getChat(a.id))?.title, "same-id-test");
		assert.equal(as(U2, () => chats.chatStore.getChat(a.id))?.title, "u2 copy");
	});

	it("writing settings as u2 never touches u1's settings", () => {
		as(U1, () => settings.writeSettings({ version: 1, dictation: { language: "en" } }));
		const before = fs.readFileSync(path.join(DATA_DIR, "users", "u1", "settings.json"), "utf8");
		as(U2, () => settings.writeSettings({ version: 1, dictation: { language: "fr" } }));
		assert.equal(fs.readFileSync(path.join(DATA_DIR, "users", "u1", "settings.json"), "utf8"), before, "u1's record is untouched");
		assert.equal(as(U2, () => settings.readSettings())?.dictation?.language, "fr");
		assert.equal(as(U1, () => settings.readSettings())?.dictation?.language, "en");
	});
});

describe("turn liveness isolation", () => {
	it("a refused replay parks only that owner's wakes and stays parked while a new turn prepares", async () => {
		const turns = await import("../src/server/turn-runs.ts");
		const id = "same-lesson";
		as(U1, () => {
			turns.requireForegroundTurn(id);
			turns.rememberTurnFailure(id, "Replay refused");
		});
		as(U2, () => {
			assert.equal(turns.turnRequiresForeground(id), false);
			assert.equal(turns.turnFailure(id), undefined);
			turns.clearForegroundTurnRequirement(id);
		});
		as(U1, () => {
			assert.equal(turns.turnFailure(id), "Replay refused");
			assert.equal(liveness.beginTurn(id), true);
			assert.equal(turns.turnFailure(id), undefined);
			assert.equal(turns.turnRequiresForeground(id), true);
			turns.clearForegroundTurnRequirement(id);
			assert.equal(turns.turnRequiresForeground(id), false);
			liveness.endTurn(id);
		});
	});
	it("a running turn of u1's is not running for u2", () => {
		const begun = as(U1, () => liveness.beginTurn("c1"));
		assert.equal(begun, true);
		assert.equal(as(U1, () => liveness.isTurnRunning("c1")), true);
		assert.equal(as(U2, () => liveness.isTurnRunning("c1")), false, "u2 must not see u1's live turn");
		assert.equal(as(U2, () => liveness.beginTurn("c1")), true, "so u2 can start the SAME chat id");
		as(U2, () => liveness.endTurn("c1"));
		as(U1, () => liveness.endTurn("c1"));
	});
});

describe("event bus isolation", () => {
	it("an event emitted in u1's scope reaches u1's listener and NOT u2's", () => {
		const seen1: string[] = [];
		const seen2: string[] = [];
		const off1 = as(U1, () => events.subscribe((e) => { seen1.push(e.type); }));
		const off2 = as(U2, () => events.subscribe((e) => { seen2.push(e.type); }));
		as(U1, () => events.emit("chats-changed", {}));
		off1();
		off2();
		assert.deepEqual(seen1, ["chats-changed"], "u1's listener heard it");
		assert.deepEqual(seen2, [], "u2's listener must not");
	});
});

describe("plugin hosts are per user", () => {
	it("two users get DIFFERENT hosts, memoized per user; no scope keeps one legacy host", async () => {
		const plugins = await import("../src/server/plugins.ts");
		const h1 = await as(U1, () => plugins.getPluginHost());
		const h2 = await as(U2, () => plugins.getPluginHost());
		assert.notEqual(h1, h2, "one user must never share another user's plugin host");
		// The same user gets the SAME host back (memoized per user, not per call).
		assert.equal(await as(U1, () => plugins.getPluginHost()), h1);
	});

	it("the transport reports the CALLING user's plugin directory", async () => {
		const { pluginTransport } = await import("../src/server/plugins.ts");
		const directoryOf = async (): Promise<string> => {
			const response = await pluginTransport.list();
			return ((await response.json()) as { directory: string }).directory;
		};
		const u1 = await as(U1, directoryOf);
		const u2 = await as(U2, directoryOf);
		assert.equal(u1, path.join(DATA_DIR, "users", "u1", "plugins"));
		assert.equal(u2, path.join(DATA_DIR, "users", "u2", "plugins"));
	});
});

describe("the worker-activity registry is per user", () => {
	it("u1's plugin activity is invisible to u2, and u2 cannot abort it by guessing its wire id", async () => {
		const { registerPluginWorkerActivity, pluginWorkerActivities, abortPluginWorkerActivity } = await import("../src/server/plugin-worker-activity.ts");
		const controller = new AbortController();
		const notify = as(U1, () => registerPluginWorkerActivity({ pluginId: "demo", pluginName: "Demo", signal: controller.signal, cancel: () => {} }));
		notify({ id: "t1", status: "running", definitionId: "d" } as never);
		assert.equal(as(U1, () => pluginWorkerActivities()).length, 1, "u1 sees their own row");
		assert.equal(as(U2, () => pluginWorkerActivities()).length, 0, "u2 sees none of u1's activity");
		assert.equal(as(U2, () => abortPluginWorkerActivity("demo:t1")), false, "u2 cannot abort u1's task");
		assert.equal(as(U1, () => abortPluginWorkerActivity("demo:t1")), true, "the owner can");
		controller.abort();
	});
});

describe("user roots are private (B2)", () => {
	it("a brand-new user's root is created 0700 the first time any store touches it", () => {
		const mode = (p: string) => (fs.statSync(p).mode & 0o777).toString(8);
		const root = path.join(DATA_DIR, "users", "fresh-user");
		assert.equal(fs.existsSync(root), false, "nothing exists yet");
		// (The chat store creates its directory on first READ too — pre-existing,
		// and true in desktop mode as well. What matters is the MODE, so this
		// case pins that rather than claiming reads never touch the disk.)
		assert.equal(as({ sub: "fresh-user" }, () => chats.chatStore.listChats()).length, 0);
		assert.equal(mode(root), "700", "the user's root is not world-readable");
		assert.equal(mode(path.join(DATA_DIR, "users")), "700", "nor is users/");
	});

	it("every user directory the app created in this file is 0700 — never the umask default", () => {
		const mode = (p: string) => (fs.statSync(p).mode & 0o777).toString(8);
		assert.equal(mode(path.join(DATA_DIR, "users", "u1")), "700");
		assert.equal(mode(path.join(DATA_DIR, "users", "u2")), "700");
	});
});

describe("boot recovery reaches every user (B4)", () => {
	it("an orphaned running job of a user who is NOT the caller is recovered, in that user's own scope", async () => {
		const jobsModule = await import("../src/server/jobs.ts");
		// A crash left u2's job "running" with no live loop; u2 never comes back.
		const chat = as(U2, () => chats.chatStore.createChat("orphaned"));
		const job = as(U2, () => jobStore.createJob({ kind: "research", chatId: chat.id, toolCallId: "call-orphan", activity: "working" }));
		const respawned: string[] = [];
		jobsModule.setJobRespawn((jobId) => { respawned.push(jobId); });
		try {
			// Run from OUTSIDE any user scope, exactly as instrumentation does at boot.
			jobsModule.recoverAllUsers();
			assert.deepEqual(respawned, [job.id], "u2's orphan was re-spawned even though u2 never asked");
			assert.equal(as(U1, () => jobStore.getJob(job.id)), null, "and it is still u2's: invisible to u1");
		} finally {
			jobsModule.setJobRespawn(() => {});
		}
	});

	it("outside hosted mode the boot sweep is a no-op", async () => {
		const jobsModule = await import("../src/server/jobs.ts");
		const respawned: string[] = [];
		jobsModule.setJobRespawn((jobId) => { respawned.push(jobId); });
		// A fresh orphan under a user directory.
		const chat = as(U2, () => chats.chatStore.createChat("desktop-orphan"));
		as(U2, () => jobStore.createJob({ kind: "research", chatId: chat.id, toolCallId: "call-desktop", activity: "working" }));
		const saved = process.env.LH_OIDC_ISSUER;
		try {
			delete process.env.LH_OIDC_ISSUER;
			jobsModule.recoverAllUsers();
			assert.deepEqual(respawned, [], "desktop mode has no users/ sweep; the single user recovers from their own poll, as before");
		} finally {
			if (saved === undefined) delete process.env.LH_OIDC_ISSUER; else process.env.LH_OIDC_ISSUER = saved;
			jobsModule.setJobRespawn(() => {});
		}
	});
});


function createHashish(sub: string): string {
	return createHash("sha256").update(sub).digest("base64url");
}
