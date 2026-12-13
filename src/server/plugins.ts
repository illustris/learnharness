import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS, dataRoot, graphFormatFile, renderSettingsFile, userPaths, usersDir } from "../../config.ts";
import packageJson from "../../package.json";
import { emit, subscribe } from "../core/event-bus.ts";
import { runAs, scopedUser, userDirectoryName, type RequestUser } from "../core/user-context.ts";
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
import { sideChats } from "./side-chat.ts";
import { createPluginInference } from "./plugin-inference.ts";
import { createPluginBackgroundTool, recoverPluginBackgroundJob } from "./plugin-background-tools.ts";
import { pluginWorkerActivities, registerPluginWorkerActivity } from "./plugin-worker-activity.ts";
import { deliverJobResult, setPluginJobRecovery, type PluginJobRecovery } from "./jobs.ts";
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
type Catalog = typeof localCatalog;
interface UserRuntime extends Runtime { catalog: Catalog }
/** The legacy single runtime (desktop / dev) — ALSO the shape tests inject to
 *  fake a host (`global.__lhPlugins = { host, ready }`), so it stays exactly
 *  that and is never turned into a map. */
interface PluginGlobal { __lhPlugins?: Runtime }
/** Per-USER runtimes (hosted mode), kept under their own key so the legacy
 *  global above keeps its contract. Keyed by the validated directory name. */
interface UserRuntimesGlobal { __lhPluginsByUser?: Map<string, UserRuntime> }

function userRuntimes(): Map<string, UserRuntime> {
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
	if (!user) return global.__lhPlugins ??= buildRuntime(localCatalog);
	return userRuntime(user);
}

function userRuntime(user: RequestUser): UserRuntime {
	const runtimes = userRuntimes();
	const key = userDirectoryName(user.sub);
	const existing = runtimes.get(key);
	if (existing) return existing;
	const catalog = createCommunityPluginCatalog({ getHost: () => runAs(user, getPluginHost), appVersion: packageJson.version, coreIds: core.ids });
	const created = { ...buildRuntime(catalog, user), catalog };
	runtimes.set(key, created);
	return created;
}

// Jobs has one process-wide recovery hook. Resolve the sweeping user's paths
// at invocation, never the user who happened to initialize a host last.
const recoverJob: PluginJobRecovery = job => {
	const directory = pluginDirectory(), taskCore = coreData();
	return recoverPluginBackgroundJob(job, {
		jobStore: stores.jobStore, deliver: deliverJobResult,
		readTask: (pluginId, taskId, requestId) => readPluginTaskRecord(directory, pluginId, taskId, requestId, taskCore),
		registerAbort: registerJobAbort, unregisterAbort: unregisterJobAbort,
	});
};

/** Construct a host (and its startup recovery) rooted in the CURRENT user's
 *  data directory — resolved inside, per call, never frozen at load. */
function buildRuntime(catalog: Catalog, owner?: RequestUser): Runtime {
	const directory = pluginDirectory(), taskCore = coreData();
	// A plugin can retain a service or invoke a callback outside its request.
	// Bind only the user, not the entire Next request's async context.
	function owned<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
		return owner ? (...args) => runAs(owner, () => fn(...args)) : fn;
	}
	function ownedApi<T extends object>(api: T): T {
		if (!owner) return api;
		return Object.fromEntries(Object.entries(api).map(([key, value]) =>
			[key, typeof value === "function" ? owned(value.bind(api)) : value])) as T;
	}
	const learning = ownedApi(createPluginLearningData({
		directory: userPaths().data, chatStore: stores.chatStore, graphStore: stores.graphStore,
		isBusy: isTurnRunning, isCompacting: compactionInFlight, projectSideThreads: sideChats.projectThreads,
		readMetadata(name) {
			assertGraphFormat();
			try { return JSON.parse(fs.readFileSync(name === "format.json" ? graphFormatFile() : renderSettingsFile(), "utf8")); }
			catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
		},
	}));
	const host = ownedApi(createPluginHost({
		directory, core: { ...core, dataDirectory: taskCore.directory }, appVersion: packageJson.version,
		// Restore interrupted build swaps before sweeping even disabled packages.
		recoverTaskRecords: () => Object.fromEntries(Object.entries(recoverPluginTaskRecords(directory, taskCore)).map(([id, error]) => [id, `Task recovery failed: ${error}`])),
		readCommunityCatalog: owned(catalog.readFeed),
		downloadCommunityUpdate: owned(catalog.downloadUpdate),
		// One admission slot across this runtime's plugins and Next route modules.
		convertDocument: createPluginDocumentConverter().convert,
		createServices({ manifest, dataDirectory, signal }) {
			const inference = createPluginInference({ signal, dataDirectory });
			const agents = ownedApi(createPluginAgentService({
				claimWorkspaceUse: owned(claimWorkspaceUse),
				store: createPluginAgentRecordStore(path.join(/* turbopackIgnore: true */ dataDirectory, "agents")),
				engineFor: owned(inference.engineFor), onUsage: owned(inference.onUsage), signal,
				onChange: owned(() => { if (!signal.aborted) emit("plugin-message", { pluginId: manifest.id, topic: "agents-changed" }); }),
			}));
			const workerActivity = registerPluginWorkerActivity({
				pluginId: manifest.id, pluginName: manifest.name, signal,
				cancel: taskId => workers.cancel(taskId),
			});
			const workers = ownedApi(createPluginWorkerService({
				claimWorkspaceUse: owned(claimWorkspaceUse),
				store: createPluginTaskRecordStore(path.join(/* turbopackIgnore: true */ dataDirectory, "tasks")),
				engineFor: owned(inference.engineFor), onUsage: owned(inference.onUsage), signal,
				onChange: owned(workerActivity),
			}));
			const api = ownedApi(inference.inference);
			// A stream is single-use. Re-enter its owner for each pull and close,
			// not just for the generator factory (which runs no inference yet).
			if (owner) api.stream = request => {
				const iterator = runAs(owner, () => inference.inference.stream(request)[Symbol.asyncIterator]());
				const stream = {
					[Symbol.asyncIterator]() { return this; },
					next: owned(iterator.next.bind(iterator)),
					return: iterator.return && owned(iterator.return.bind(iterator)),
					throw: iterator.throw && owned(iterator.throw.bind(iterator)),
				};
				return stream;
			};
			return { learning, inference: api, agents, workers,
				createBackgroundTool(context, definition) {
					const tool = createPluginBackgroundTool({
						pluginId: manifest.id, context, definition, workers, signal, jobStore: stores.jobStore,
						deliver: deliverJobResult, isActive: () => !signal.aborted,
						registerAbort: registerJobAbort, unregisterAbort: unregisterJobAbort,
					});
					return { ...tool, execute: owned(tool.execute) };
				},
			};
		},
		subscribeEvents: owned(listener => subscribe(owned(listener))),
		onChange: owned(communityEnabled => emit("plugins-changed", { communityEnabled })),
		onNotification: owned(notification => emit("plugin-message", notification)),
	}));
	// Defer recovery/activation until the runtime is published.
	const ready = Promise.resolve().then(async () => {
		setPluginJobRecovery(recoverJob);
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

const localCatalog = createCommunityPluginCatalog({ getHost: getPluginHost, appVersion: packageJson.version, coreIds: core.ids });
function currentCatalog(): Catalog {
	const user = scopedUser();
	return user ? userRuntime(user).catalog : localCatalog;
}

// Resolve at call time, even for destructured route handlers. The pinned
// README image cache and host callbacks belong to the same user runtime.
export const communityPluginCatalog: Catalog = {
	list: request => currentCatalog().list(request),
	readme: (id, request) => currentCatalog().readme(id, request),
	readmeImage: (id, request) => currentCatalog().readmeImage(id, request),
	install: (id, request) => currentCatalog().install(id, request),
	uninstall: (id, request) => currentCatalog().uninstall(id, request),
	updateSettings: (id, request) => currentCatalog().updateSettings(id, request),
	setAutomaticUpdates: (id, request) => currentCatalog().setAutomaticUpdates(id, request),
	stageUpdate: (id, request) => currentCatalog().stageUpdate(id, request),
	readFeed: signal => currentCatalog().readFeed(signal),
	downloadUpdate: (listing, release, signal) => currentCatalog().downloadUpdate(listing, release, signal),
};
