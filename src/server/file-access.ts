/** Current optional learner-source preferences, wired by the server
 * composition root into the #157 policy seam. Mandatory #421 protection
 * stays in fs-shared; do NOT add a whole data/userData denial here. */
import os from "node:os";
import path from "node:path";
import type { FileAccessPolicy } from "../agent/tools/file-access.ts";
import { readFileAccessSettings } from "../store/settings.ts";
import { hostedMode } from "./hosted-config.ts";
import { usersDir } from "../../config.ts";

export function expandFolder(folder: string, home: string = os.homedir()): string {
	if (folder === "~") return home;
	if (folder.startsWith("~/")) return path.join(home, folder.slice(2));
	if (!path.isAbsolute(folder)) throw new Error("Invalid file-access folder for this server filesystem");
	return path.resolve(folder);
}

/** The operator's shared learner-source folders for a hosted deployment:
 *  LH_HOSTED_FOLDERS, `~`/absolute syntax, resolved against the SERVER user's
 *  home. Unset or empty = no learner-source access for anyone. */
export function hostedFolders(env: Record<string, string | undefined> = process.env, home: string = os.homedir()): string[] {
	const raw = env.LH_HOSTED_FOLDERS?.split(",").map((folder) => folder.trim()).filter(Boolean) ?? [];
	const folders: string[] = [];
	for (const folder of raw) {
		const expanded = expandFolder(folder, home);
		// A folder that IS the users root would hand every user's data to every
		// other user's agent; the runtime guard refuses it too, but it must not
		// be offered as an allowed root in the first place.
		if (isWithinDir(expanded, usersDir()) || isWithinDir(usersDir(), expanded)) continue;
		if (!folders.includes(expanded)) folders.push(expanded);
	}
	return folders;
}

/** True when `child` is `root` or lies underneath it (lexical, both resolved). */
function isWithinDir(child: string, root: string): boolean {
	const rel = path.relative(path.resolve(root), path.resolve(child));
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function fileAccessPolicy(): FileAccessPolicy {
	// HOSTED MODE: the per-user Settings editor is hidden and IGNORED. Read-only
	// file tools default to the server user's home, so an unrestricted policy
	// would let one user's agent read another user's exported files. Only the
	// operator's LH_HOSTED_FOLDERS are ever readable, and nothing else.
	if (hostedMode()) return { restricted: true, folders: hostedFolders() };
	const result = readFileAccessSettings();
	if (!result.ok) return { restricted: true, folders: [], error: result.error };
	return { restricted: result.settings.restricted, folders: result.settings.folders.map((folder) => expandFolder(folder)) };
}

/** Safe UI diagnostic, no raw JSON/file contents. A corrupt record must
 * not make the restriction toggle appear safely OFF while reads are blocked. */
export function fileAccessConfigurationError(): string | null {
	const result = readFileAccessSettings();
	return result.ok ? null : result.error;
}
