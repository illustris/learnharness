import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { hostedSessionsDir } from "../../config.ts";

// One database per installation, never in a learner's workspace. Proxy and
// route handlers can load in separate Next module contexts in one process.
const runtime = process as typeof process & { __lhLoginStore?: DatabaseSync };
const capacity = 10_000;

function database() {
	if (runtime.__lhLoginStore) return runtime.__lhLoginStore;
	const dir = hostedSessionsDir();
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (!lstatSync(dir).isDirectory()) throw new Error("Invalid sign-in directory");
	chmodSync(dir, 0o700);
	const file = path.join(/* turbopackIgnore: true */ dir, "sessions.sqlite");
	const stat = lstatSync(file, { throwIfNoEntry: false });
	if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("Invalid sign-in store");
	const db = new DatabaseSync(file);
	try {
		chmodSync(file, 0o600);
		db.exec(`CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, expires INTEGER NOT NULL, sealed BLOB NOT NULL);
			CREATE INDEX IF NOT EXISTS expiry ON sessions(expires)`);
		const sweep = db.prepare("DELETE FROM sessions WHERE expires <= ?");
		sweep.run(Date.now());
		setInterval(() => {
			try { sweep.run(Date.now()); }
			catch { console.error("[auth] Sign-in cleanup unavailable"); }
		}, 60 * 60_000).unref();
		return runtime.__lhLoginStore = db;
	} catch (error) { db.close(); throw error; }
}

/** The 256-bit random cookie is required even with a complete database
 * backup. Bind ciphertext to this issuer, client and server key as well. */
export function loginRecord(handle: string, issuer: string, client: string, secret?: Uint8Array | string) {
	const context = JSON.stringify(["learnharness-session-v1", issuer, client]);
	const id = createHash("sha256").update(context).update(handle).digest("hex");
	const key = Buffer.from(hkdfSync("sha256", handle, secret ?? "", context, 32));
	const db = database();
	function seal(text: string) {
		const iv = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", key, iv);
		const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
		return Buffer.concat([iv, cipher.getAuthTag(), body]);
	}
	function remove() { db.prepare("DELETE FROM sessions WHERE id = ?").run(id); }
	return {
		id, remove,
		create(text: string, expires: number) {
			db.prepare("DELETE FROM sessions WHERE expires <= ?").run(Date.now());
			const result = db.prepare("INSERT INTO sessions SELECT ?, ?, ? WHERE (SELECT count(*) FROM sessions) < ?")
				.run(id, expires, seal(text), capacity);
			if (!result.changes) throw new Error("Sign-in capacity exhausted");
		},
		update(text: string, expires: number) {
			// Never insert here: logout may have won during provider I/O.
			return db.prepare("UPDATE sessions SET sealed = ?, expires = ? WHERE id = ? AND expires > ?")
				.run(seal(text), expires, id, Date.now()).changes === 1;
		},
		read() {
			const row = db.prepare("SELECT sealed FROM sessions WHERE id = ? AND expires > ?").get(id, Date.now());
			if (!row) return;
			const sealed = row.sealed as Uint8Array;
			try {
				const cipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
				cipher.setAuthTag(sealed.subarray(12, 28));
				return Buffer.concat([cipher.update(sealed.subarray(28)), cipher.final()]).toString("utf8");
			} catch {
				// Corrupt record or changed encryption key: require a fresh login.
				remove();
				return;
			}
		},
	};
}
