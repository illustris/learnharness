import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS, dataRoot, graphFormatFile, renderSettingsFile, userPaths, usersDir } from "../../config.ts";
import packageJson from "../../package.json";
import { emit, subscribe } from "../core/event-bus.ts";
import { scopedUser, userDirectoryName } from "../core/user-context.ts";
import { claimWorkspaceUse, withWorkspaceUse, workspaceOwner } from "../core/workspace-use.ts";
import { ArchiveError, privatePath } from "../store/learning-archives/records.ts";
import { createPluginAgentService } from "../agent/plugin-agents.ts";
import { createPluginWorkerService } from "../agent/plugin-workers.ts";
import { registerJobAbort, unregisterJobAbort } from "../agent/subagents/aborts.ts";
import { createPluginAgentRecordStore } from "../store/plugin-agent-records.ts";
import { createPluginTaskRecordStore, readPluginTaskRecord, recoverPluginTaskRecords } from "../store/plugin-task-records.ts";
import corePluginIds from "../../core-plugins.json";
import { assertGraphFormat } from "../store/graph-format.ts";
import { createPluginLearningData } from "./plugin-learning.ts";
import { createPluginInference } from "./plugin-inference.ts";
import { createPluginBackgroundTool, recoverPluginBackgroundJob } from "./plugin-background-tools.ts";
import { pluginWorkerActivities, registerPluginWorkerActivity } from "./plugin-worker-activity.ts";
import { deliverJobResult, setPluginJobRecovery } from "./jobs.ts";
import { createPluginHost, readState } from "./plugin-host.ts";
import { createCommunityPluginCatalog } from "./community-plugin-catalog.ts";
import { createPluginTransport } from "./plugin-transport.ts";
import { createPluginDocumentConverter } from "./plugin-documents.ts";
import type { AgentBuildOptions } from "../agent/teacher-agent.ts";
import { stores } from "./stores.ts";
import { isTurnRunning } from "./turn-liveness.ts";
import { compactionInFlight } from "./compaction.ts";

/** The user's plugin package directory (one per user in hosted mode). */
function pluginDirectory(): string {
	return path.join(/* turbopackIgnore: true */ userPaths().data, "plugins");
}
// Explicitly staged by build-server, not discovered by Next's filesystem tracer.
// `directory` and `ids` are shipped assets (constant); the DATA directory is
// per user.
const core = {
	directory: path.join(/* turbopackIgnore: true */ PATHS.root, "core-plugins"),
	dataDirectory: (): string => path.join(/* turbopackIgnore: true */ userPaths().data, "core-plugin-data"),
	ids: corePluginIds,
};
function coreData() {
	return { directory: core.dataDirectory(), ids: core.ids };
}
type Host = ReturnType<typeof createPluginHost>;
interface Runtime { host: Host; ready: Promise<void> }
/** The legacy single runtime (desktop / dev) — ALSO the shape tests inject to
 *  fake a host (`global.__lhPlugins = { host, ready }`), so it stays exactly
 *  that and is never turned into a map. */
interface PluginGlobal { __lhPlugins?: Runtime }
/** Per-USER runtimes (hosted mode), kept under their own key so the legacy
 *  global above keeps its contract. Keyed by the validated directory name. */
interface UserRuntimesGlobal { __lhPluginsByUser?: Map<string, Runtime> }

function userRuntimes(): Map<string, Runtime> {
	const g = globalThis as typeof globalThis & UserRuntimesGlobal;
	return (g.__lhPluginsByUser ??= new Map());
}

/** Called inside the owner's cut. Never create a host, await startup, discover
 * packages or create a data directory just to inspect archive eligibility. */
export function assertArchivePlugins(affected?: Set<string>): void {
	workspaceOwner();
	const global = globalThis as typeof globalThis & PluginGlobal & UserRuntimesGlobal;
	const user = scopedUser();
	const cached = user ? global.__lhPluginsByUser?.get(userDirectoryName(user.sub)) : global.__lhPlugins;
	const plugins = cached?.host.list() ?? [];
	if (pluginWorkerActivities().length) {
		throw new ArchiveError(409, "workspace_busy", "Wait for plugin tasks to finish.");
	}
	if (plugins.some(p => p.origin === "community" && p.status === "active" && p.manifest?.backend)) {
		throw new ArchiveError(409, "workspace_busy", "Disable active community plugins before transferring learning data.");
	}
	if (!affected?.size) return;
	// Core backends cache these files. Check both the persisted choice (even
	// on a cold host) and the live host in case its state has changed on disk.
	const root = dataRoot();
	if (user) {
		for (const parent of [usersDir(), root]) {
			const stat = fs.lstatSync(parent, { throwIfNoEntry: false });
			if (stat && !stat.isDirectory()) throw new ArchiveError(422, "invalid_archive", "Unsafe plugin state directory.");
		}
	}
	const state = readState(privatePath(root, "plugins-state.json"));
	for (const id of affected) {
		if (core.ids.includes(id) && (state.enabled[id] === true || plugins.some(p => p.origin === "core" && p.id === id && p.enabled))) {
			throw new ArchiveError(409, "workspace_busy", `Disable ${id} before importing its data.`);
		}
	}
}

/** One composition per user for every Next entry. Importing this module does
 *  not load plugin code or touch plugin storage; a user's host is created
 *  lazily on their first request that needs it. In hosted mode each user gets
 *  their OWN host — plugin packages, enablement state and plugin data live
 *  under their data root — so one user's enabled plugin is not enabled for
 *  another, and no plugin run reads another user's data.
 *
 *  Outside hosted mode this is the ORIGINAL single process-wide runtime under
 *  `__lhPlugins`, byte-for-byte. */
function runtime(): Runtime {
	const global = globalThis as typeof globalThis & PluginGlobal;
	const user = scopedUser();
	// Legacy path (no hosted user): the single process-wide runtime.
	if (!user) return global.__lhPlugins ??= buildRuntime();
	// Hosted path: this user's own runtime, memoized per user.
	const runtimes = userRuntimes();
	const key = userDirectoryName(user.sub);
	const existing = runtimes.get(key);
	if (existing) return existing;
	const created = buildRuntime();
	runtimes.set(key, created);
	return created;
}

/** Construct a host (and its startup recovery) rooted in the CURRENT user's
 *  data directory — resolved inside, per call, never frozen at load. */
function buildRuntime(): Runtime {
	const learning = createPluginLearningData({
		directory: userPaths().data, chatStore: stores.chatStore, graphStore: stores.graphStore,
		isBusy: isTurnRunning, isCompacting: compactionInFlight,
		readMetadata(name) {
			assertGraphFormat();
			try { return JSON.parse(fs.readFileSync(name === "format.json" ? graphFormatFile() : renderSettingsFile(), "utf8")); }
			catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
		},
	});
	const installationErrors: Record<string, string> = Object.create(null);
	const host = createPluginHost({
		directory: pluginDirectory(), core: { ...core, dataDirectory: core.dataDirectory() }, appVersion: packageJson.version, installationErrors,
		// The process-global runtime owns one admission slot across all plugins
		// and every separately compiled Next route module.
		convertDocument: createPluginDocumentConverter().convert,
		createServices({ manifest, dataDirectory, signal }) {
			const inference = createPluginInference({ signal, dataDirectory });
			const agents = createPluginAgentService({
				claimWorkspaceUse,
				store: createPluginAgentRecordStore(path.join(/* turbopackIgnore: true */ dataDirectory, "agents")),
				engineFor: inference.engineFor, onUsage: inference.onUsage, signal,
				onChange: () => { if (!signal.aborted) emit("plugin-message", { pluginId: manifest.id, topic: "agents-changed" }); },
			});
			const workerActivity = registerPluginWorkerActivity({
				pluginId: manifest.id, pluginName: manifest.name, signal,
				cancel: taskId => workers.cancel(taskId),
			});
			const workers = createPluginWorkerService({
				claimWorkspaceUse,
				store: createPluginTaskRecordStore(path.join(/* turbopackIgnore: true */ dataDirectory, "tasks")),
				engineFor: inference.engineFor, onUsage: inference.onUsage, signal,
				onChange: workerActivity,
			});
			return { learning, inference: inference.inference, agents, workers,
				createBackgroundTool(context, definition) {
					return createPluginBackgroundTool({
						pluginId: manifest.id, context, definition, workers, signal, jobStore: stores.jobStore,
						deliver: deliverJobResult, isActive: () => !signal.aborted,
						registerAbort: registerJobAbort, unregisterAbort: unregisterJobAbort,
					});
				},
			};
		},
		subscribeEvents: subscribe,
		onChange: communityEnabled => emit("plugins-changed", { communityEnabled }),
		onNotification: (notification) => emit("plugin-message", notification),
	});
	// Defer recovery/activation until the process-wide holder is published.
	const ready = Promise.resolve().then(async () => {
		setPluginJobRecovery(job => recoverPluginBackgroundJob(job, {
			jobStore: stores.jobStore, deliver: deliverJobResult,
			readTask: (pluginId, taskId, requestId) => readPluginTaskRecord(pluginDirectory(), pluginId, taskId, requestId, coreData()),
			registerAbort: registerJobAbort, unregisterAbort: unregisterJobAbort,
		}));
		// Exclusive bootstrap sweep, including disabled packages whose services
		// will not construct. Read-only job recovery never activates plugin code.
		for (const [id, error] of Object.entries(recoverPluginTaskRecords(pluginDirectory(), coreData()))) {
			installationErrors[id] = `Task recovery failed: ${error}`;
		}
		// List and Off stay available during asynchronous saved community activation.
		await host.initialize({ backgroundCommunity: true });
	});
	return { host, ready };
}

export function initializePlugins(): Promise<void> { return withWorkspaceUse(() => runtime().ready); }
export function getPluginHost(): Promise<Host> {
	return withWorkspaceUse(async () => {
		const { host, ready } = runtime();
		await ready;
		return host;
	});
}
/** Await startup once; actual factories run synchronously during per-turn Agent construction. */
export async function getPluginAgentContributions(): Promise<NonNullable<AgentBuildOptions["pluginContributions"]>> {
	return (await getPluginHost()).agentContributions;
}
/** Await startup before reading canonical truth; the returned resolver itself is synchronous. */
export async function getPluginQuestionTypeResolver(): Promise<Host["resolveQuestionType"]> {
	return (await getPluginHost()).resolveQuestionType;
}
export const pluginTransport = createPluginTransport({ getHost: getPluginHost, directory: pluginDirectory });

export const communityPluginCatalog = createCommunityPluginCatalog({ getHost: getPluginHost, appVersion: packageJson.version, coreIds: core.ids });
