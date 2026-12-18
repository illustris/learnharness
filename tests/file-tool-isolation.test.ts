/**
 * FILE-TOOL ISOLATION (hosted multi-user wave) — the read-only file tools run
 * as the SERVER user, so without a guard user A's agent could read user B's
 * exported files by path. In hosted mode: the whole users root is refused
 * EXCEPT the calling user's own directory, and the policy is the operator's
 * (LH_HOSTED_FOLDERS) — never the per-user setting.
 *
 * LH_DATA_DIR and hosted mode are set BEFORE any config-loading import.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { runAs } from "../src/core/user-context.ts";

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "lh-filetools-"));
process.env.LH_DATA_DIR = DATA_DIR;
process.env.LH_AUTH_FILE = path.join(DATA_DIR, "auth.json");
delete process.env.LH_DESKTOP_SERVER;
delete process.env.LH_DESKTOP_API_SECRET;
process.env.LH_OIDC_ISSUER = "http://idp.example/realms/lh";
process.env.LH_OIDC_CLIENT_ID = "learnharness";
delete process.env.LH_HOSTED_FOLDERS;

const U1 = { sub: "u1" };
const U2 = { sub: "u2" };
const as = <T>(user: typeof U1, fn: () => T): T => runAs(user, fn);

let fsShared: typeof import("../src/agent/tools/fs-shared.ts");
let serverPolicy: typeof import("../src/server/file-access.ts");
let usersRoot = "";

/** A file inside a user's data directory, with its parents created. */
function seed(relative: string): string {
	const file = path.join(DATA_DIR, "users", relative);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "x");
	return file;
}

before(async () => {
	fsShared = await import("../src/agent/tools/fs-shared.ts");
	serverPolicy = await import("../src/server/file-access.ts");
	const config = await import("../config.ts");
	usersRoot = config.usersDir();
	fs.mkdirSync(usersRoot, { recursive: true });
});
after(() => fs.rmSync(DATA_DIR, { recursive: true, force: true }));

describe("the pure rule", () => {
	it("refuses anything under the users root except the caller's own directory", () => {
		const root = "/data/users";
		const own = "/data/users/alice";
		assert.equal(fsShared.crossesIntoOtherUserData("/data/users/bob/chats/c.json", root, own), true, "another user's file");
		assert.equal(fsShared.crossesIntoOtherUserData("/data/users/bob", root, own), true, "another user's directory itself");
		assert.equal(fsShared.crossesIntoOtherUserData("/data/users", root, own), true, "the users root itself (lists everyone)");
		assert.equal(fsShared.crossesIntoOtherUserData("/data/users/alice/chats/c.json", root, own), false, "the caller's OWN data stays readable");
		assert.equal(fsShared.crossesIntoOtherUserData("/home/learner/notes.md", root, own), false, "outside the users root is not this rule's concern");
		assert.equal(fsShared.crossesIntoOtherUserData("/data/users-bob/x", root, own), false, "a sibling whose NAME merely starts with the root");
	});

	it("with no own directory (no user in scope) everything under the users root is refused", () => {
		assert.equal(fsShared.crossesIntoOtherUserData("/data/users/alice/x", "/data/users", undefined), true);
	});
});

describe("resolveSourcePath under the real guard", () => {
	it("protects the server sign-in store even via a workspace alias", () => {
		const sessions = path.join(DATA_DIR, ".hosted-sessions");
		fs.mkdirSync(sessions);
		const alias = path.join(DATA_DIR, "alias");
		fs.symlinkSync(sessions, alias, "dir");
		for (const dir of [sessions, alias]) {
			assert.throws(() => as(U1, () => fsShared.resolveSourcePath(path.join(dir, "sessions.sqlite"))), /protected location/i);
		}
	});
	it("u1 can read their own record but cannot read u2's, by exact path", () => {
		const mine = seed("u1/notes.md");
		const theirs = seed("u2/secret-exports.md");
		assert.equal(as(U1, () => fsShared.resolveSourcePath(mine)), mine);
		assert.throws(() => as(U1, () => fsShared.resolveSourcePath(theirs)), /protected location/i);
		assert.equal(as(U2, () => fsShared.resolveSourcePath(theirs)), theirs, "the owner can read their own");
		assert.throws(() => as(U2, () => fsShared.resolveSourcePath(mine)), /protected location/i);
	});

	it("a symlink pointing into another user's directory is refused too (realpath is checked)", () => {
		const theirs = seed("u2/linked-target.md");
		const link = path.join(DATA_DIR, "u1", "sneaky-link.md");
		fs.mkdirSync(path.dirname(link), { recursive: true });
		try { fs.symlinkSync(theirs, link); }
		catch (error) {
			// Only a genuine platform limitation (privilege, filesystem) skips this.
			assert.fail(`could not create a symlink to test the canonical-path guard: ${String(error)}`);
		}
		// The link lives in u1's own directory, so the LEXICAL path is allowed;
		// the guard must refuse the canonical target.
		assert.throws(() => as(U1, () => fsShared.resolveSourcePath(link)), /protected location/i);
	});
});

describe("the hosted policy", () => {
	it("is always restricted, with ONLY the operator's folders — never the per-user setting", () => {
		delete process.env.LH_HOSTED_FOLDERS;
		assert.deepEqual(as(U1, () => serverPolicy.fileAccessPolicy()), { restricted: true, folders: [] });
		process.env.LH_HOSTED_FOLDERS = `~/shared, ${path.join(DATA_DIR, "public")}`;
		const home = os.homedir();
		assert.deepEqual(as(U1, () => serverPolicy.fileAccessPolicy()), { restricted: true, folders: [path.join(home, "shared"), path.join(DATA_DIR, "public")] });
		assert.deepEqual(as(U2, () => serverPolicy.fileAccessPolicy()), as(U1, () => serverPolicy.fileAccessPolicy()), "identical for every user: it is the operator's");
	});

	it("an operator folder that IS the users root is dropped, never offered as a root", () => {
		process.env.LH_HOSTED_FOLDERS = usersRoot;
		assert.deepEqual(as(U1, () => serverPolicy.fileAccessPolicy()).folders, []);
		process.env.LH_HOSTED_FOLDERS = path.join(usersRoot, "u2");
		assert.deepEqual(as(U1, () => serverPolicy.fileAccessPolicy()).folders, [], "one user's directory cannot become everyone's allowed folder");
	});
});
