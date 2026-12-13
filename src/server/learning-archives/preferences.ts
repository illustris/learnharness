import { isDeepStrictEqual } from "node:util";
import { parseSettings as parseDrawingPad } from "../../../plugins/drawing-pad/src/settings.ts";
import { parseSettings as parseRichCodeBlocks } from "../../../plugins/rich-code-blocks/src/contract.ts";
import { allSegmentPaths } from "../../agent/prompt-segments.ts";
import { CUSTOM_PROVIDER } from "../../core/auth-keys.ts";
import { CLAUDE_CODE_PROVIDER } from "../../core/contracts/claude-code.ts";
import { ANTIGRAVITY_PROVIDER } from "../../core/contracts/antigravity.ts";
import { IMPORT_SETTINGS_SECTIONS as sections } from "../../core/events.ts";
import type { ImportReview } from "../../core/learning-archives.ts";
import { WRITABLE_TOOL_KEYS } from "../../core/pending.ts";
import { isValidSegmentPath } from "../../core/prompt-segments.ts";
import {
	BACKGROUND_MODEL_ROLES, CURRENT_SETTINGS_VERSION, DEFAULT_THINKING_ORDER, MODEL_SLOTS,
	type AgentSettings, type ModelSlot, type UserSettings,
} from "../../core/settings.ts";
import { DEFAULT_THEME_ID, isBuiltinThemeId, isThemeId, parseThemeFile, type ThemeFile } from "../../core/themes.ts";
import { json, object } from "../../store/learning-archives/json.ts";
import { ArchiveError, bound, MiB, stage, text, valid, type StagedRecord } from "../../store/learning-archives/records.ts";
import { SETTINGS_SECTIONS } from "../settings-body.ts";
import { admitPin, admitSlots } from "./models.ts";

const agentKeys = ["tools", "search", "graphTools", "prompts", "models"] as const;
type Row = Record<string, unknown>;
type Mode = "restore" | "merge";
type Plugin = "drawing-pad" | "rich-code-blocks";

function index(records: StagedRecord[]) {
	const themes = new Map<string, StagedRecord>(), prompts = new Map<string, StagedRecord>();
	const plugins = new Map<Plugin, StagedRecord>();
	let settings: StagedRecord | undefined;
	for (const record of records) {
		const { kind, id } = record;
		switch (kind) {
			case "settings":
				valid(!settings && id === "");
				settings = record;
				break;
			case "theme":
				valid(isThemeId(id) && !isBuiltinThemeId(id) && !themes.has(id));
				themes.set(id, record);
				break;
			case "prompt":
				valid(isValidSegmentPath(id) && !prompts.has(id));
				bound(record.bytes, MiB);
				prompts.set(id, record);
				break;
			case "drawing-pad": case "rich-code-blocks":
				valid(!plugins.has(kind) && id === "");
				plugins.set(kind, record);
		}
	}
	return { settings, themes, prompts, plugins };
}

async function readSettings(record: StagedRecord) {
	const raw = await json(record);
	valid(object(raw) && raw.version === CURRENT_SETTINGS_VERSION, "Invalid or unsupported settings record.");
	return raw;
}

// Check the raw destination before carrying it into a write. The tolerant store
// view can substitute a blocked policy, or erase a malformed agent altogether.
async function destination(record?: StagedRecord): Promise<UserSettings> {
	if (!record) return { version: CURRENT_SETTINGS_VERSION };
	const raw = await readSettings(record);
	valid(raw.customProvider === undefined || object(raw.customProvider), "Invalid destination provider settings.");
	for (const section of [...sections, "general", "claudeCode"] as const) {
		if (raw[section] !== undefined) valid(SETTINGS_SECTIONS[section](raw[section]).ok,
			"Repair invalid destination settings or file access before importing preferences.");
	}
	const settings = raw as UserSettings;
	checkPins(settings.models);
	checkPins(settings.agent?.models);
	return settings;
}

const localProviders = new Set<string>([CUSTOM_PROVIDER.id, CLAUDE_CODE_PROVIDER, ANTIGRAVITY_PROVIDER]);

function checkPins<Key extends string>(pins: Partial<Record<Key, ModelSlot>> | undefined, exportWarnings?: string[]) {
	if (!pins) return;
	for (const name of Object.keys(pins) as Key[]) {
		const pin = pins[name]!;
		if (pin.model) valid(pin.model.provider.trim() && pin.model.id.trim());
		valid(pin.thinkingLevel === undefined || pin.thinkingLevel === "off" || DEFAULT_THINKING_ORDER.some(l => l === pin.thinkingLevel));
		if (exportWarnings && pin.model && localProviders.has(pin.model.provider)) {
			delete pins[name];
			exportWarnings.push("A local-only model selection was omitted.");
		}
	}
}

async function project(record: StagedRecord, importing: boolean, warnings: string[]): Promise<UserSettings> {
	const raw = await readSettings(record);
	const result: UserSettings = { version: CURRENT_SETTINGS_VERSION };
	for (const section of sections) {
		let value = raw[section];
		if (value === undefined) continue;
		// Only language is portable. An archive cannot select where audio is sent.
		if (section === "dictation") {
			valid(object(value));
			if (!importing && value.language === undefined) continue;
			value = value.language === undefined ? {} : { language: value.language };
		}
		if (section === "agent") {
			valid(object(value));
			const agent: Row = {};
			for (const key of agentKeys) if (value[key] !== undefined) agent[key] = value[key];
			if (!importing && object(agent.tools)) {
				const tools = agent.tools;
				agent.tools = Object.fromEntries(WRITABLE_TOOL_KEYS.filter(k => k in tools).map(k => [k, tools[k]]));
			}
			value = agent;
		}
		const parsed = SETTINGS_SECTIONS[section](value);
		valid(parsed.ok, `Invalid ${section} preferences.`);
		Object.assign(result, { [section]: parsed.settings });
	}
	// PUT parsers drop extra fields. An archive may not smuggle those fields
	// through as if they were part of the portable schema.
	if (importing) valid(isDeepStrictEqual(raw, result), "Unexpected or invalid settings fields.");
	checkPins(result.models, importing ? undefined : warnings);
	checkPins(result.agent?.models, importing ? undefined : warnings);
	if (result.agent?.models && !Object.keys(result.agent.models).length) delete result.agent.models;
	if (result.models && !Object.keys(result.models).length) delete result.models;
	return result;
}

async function readTheme(record: StagedRecord, importing = false): Promise<ThemeFile> {
	const raw = await json(record), parsed = parseThemeFile(raw);
	valid(parsed.ok && (!importing || isDeepStrictEqual(raw, parsed.theme)), "Invalid custom theme.");
	return parsed.theme;
}

async function pluginSettings(record: StagedRecord) {
	const raw = await json(record);
	try {
		return record.kind === "drawing-pad" ? parseDrawingPad(raw) : parseRichCodeBlocks(raw);
	} catch {
		throw new ArchiveError(422, "invalid_archive", `Invalid ${record.kind} settings.`);
	}
}

async function knownPrompts(records: Map<string, StagedRecord>, warnings: string[]) {
	const prompts = new Map<string, string>();
	if (!records.size) return prompts;
	const known = new Set(allSegmentPaths());
	for (const [id, record] of records) {
		const content = await text(record);
		bound(Buffer.byteLength(content), MiB);
		if (known.has(id)) prompts.set(id, content);
		else warnings.push(`Skipped obsolete prompt segment ${id}.`);
	}
	return prompts;
}

function mapTheme(settings: UserSettings, themes: Map<string, string>, warnings: string[]) {
	const appearance = settings.appearance;
	if (!appearance?.theme || isBuiltinThemeId(appearance.theme)) return;
	const mapped = themes.get(appearance.theme);
	if (!mapped) warnings.push("The selected custom theme is unavailable; using Default.");
	appearance.theme = mapped ?? DEFAULT_THEME_ID;
}

export async function portablePreferences(records: StagedRecord[], dir: string, warnings: string[]): Promise<StagedRecord[]> {
	const source = index(records), result: StagedRecord[] = [];
	const prompts = await knownPrompts(source.prompts, warnings);
	for (const id of prompts.keys()) result.push(source.prompts.get(id)!);
	const themes = new Map<string, string>();
	for (const [id, record] of source.themes) {
		result.push(await stage(dir, "theme", id, JSON.stringify(await readTheme(record))));
		themes.set(id, id);
	}
	if (source.settings) {
		const settings = await project(source.settings, false, warnings);
		mapTheme(settings, themes, warnings);
		const switches = settings.agent?.prompts;
		if (switches) for (const id of Object.keys(switches)) {
			if (prompts.has(id)) continue;
			delete switches[id];
			warnings.push("Skipped a prompt switch without a supported override.");
		}
		result.push(await stage(dir, "settings", "", JSON.stringify(settings)));
	}
	for (const [kind, record] of source.plugins) {
		result.push(await stage(dir, kind, "", JSON.stringify(await pluginSettings(record))));
	}
	return result;
}

async function planThemes(incoming: Map<string, StagedRecord>, local: Map<string, StagedRecord>,
	changes: StagedRecord[], warnings: string[]) {
	const mapped = new Map<string, string>(), occupied = new Map(local);
	const parsed = new Map<string, ThemeFile>();
	for (const [base, record] of incoming) {
		const theme = await readTheme(record, true);
		let id = base;
		for (let n = 2; ; n++) {
			const current = occupied.get(id);
			if (!current && !isBuiltinThemeId(id) && (id === base || !incoming.has(id))) {
				const change = { ...record, id };
				changes.push(change);
				occupied.set(id, change);
				parsed.set(id, theme);
				break;
			}
			if (current) {
				if (!parsed.has(id)) parsed.set(id, await readTheme(current));
				if (isDeepStrictEqual(parsed.get(id), theme)) break;
			}
			const suffix = `-${n}`;
			id = `${base.slice(0, 64 - suffix.length).replace(/-+$/g, "")}${suffix}`;
		}
		if (id !== base) warnings.push(`Imported theme ${base} uses ${id} to avoid a name conflict.`);
		mapped.set(base, id);
	}
	return mapped;
}

// Only combine preferences for the same model. Coordinates are one choice,
// never two independently mergeable strings.
function combinePin<T extends ModelSlot>(pin: T, previous: T | undefined, mode: Mode): T {
	if (mode === "restore" || !previous) return pin;
	if (previous.model && pin.model && !isDeepStrictEqual(previous.model, pin.model)) return previous;
	return { ...pin, ...previous };
}

function planModels(settings: UserSettings, local: UserSettings, mode: Mode, warnings: string[]) {
	const slots = settings.models ?? {}, roles = settings.agent?.models ?? {};
	// Keep changes separate from existing selections. A locked or unavailable
	// selection is not a reason to drop an unchanged destination preference.
	const changes: NonNullable<UserSettings["models"]> = {};
	for (const key of MODEL_SLOTS) {
		const previous = local.models?.[key], incoming = slots[key];
		if (incoming) {
			const pin = combinePin(incoming, previous, mode);
			if (isDeepStrictEqual(pin, previous)) slots[key] = previous;
			else {
				changes[key] = pin;
				delete slots[key];
			}
		} else if (previous && (mode === "merge" || (previous.model && localProviders.has(previous.model.provider)))) {
			slots[key] = previous;
		}
	}
	Object.assign(slots, admitSlots(changes, warnings, local.models));
	if (Object.keys(slots).length) settings.models = slots;
	else delete settings.models;
	for (const role of BACKGROUND_MODEL_ROLES) {
		const previous = local.agent?.models?.[role], incoming = roles[role];
		if (incoming) {
			const pin = combinePin(incoming, previous, mode);
			const choice = isDeepStrictEqual(pin, previous) ? previous : admitPin(pin, warnings, previous);
			if (choice) roles[role] = choice;
			else delete roles[role];
		} else if (previous && (mode === "merge" || (previous.model && localProviders.has(previous.model.provider)))) {
			roles[role] = previous;
		}
	}
	if (Object.keys(roles).length) (settings.agent ??= {}).models = roles;
	else if (settings.agent) delete settings.agent.models;
}

function fillAbsent(local: Row, incoming: Row): Row {
	const result = { ...local };
	for (const [key, value] of Object.entries(incoming)) {
		const previous = local[key];
		if (previous === undefined) result[key] = value;
		else if (object(previous) && object(value)) result[key] = fillAbsent(previous, value);
	}
	return result;
}

function planDelta(local: UserSettings, settings: UserSettings, mode: Mode): UserSettings {
	const result = { ...local };
	for (const section of sections) {
		const previous = local[section], incoming = settings[section];
		if (section === "agent") continue;
		if (incoming && Object.keys(incoming).length) {
			Object.assign(result, { [section]: mode === "merge" && previous && section !== "models"
				? fillAbsent({ ...previous }, { ...incoming }) : incoming });
		} else if (mode === "restore" && previous && Object.keys(previous).length) delete result[section];
	}
	if (local.dictation) {
		const { language: _language, ...routing } = local.dictation;
		if (Object.keys(routing).length) result.dictation = { ...routing, ...result.dictation };
	}
	const agent: AgentSettings = { ...local.agent };
	for (const key of agentKeys) {
		if (key === "prompts") continue;
		const value = settings.agent?.[key], previous = agent[key];
		if (value && Object.keys(value).length) {
			Object.assign(agent, { [key]: mode === "merge" && previous && key !== "models"
				? fillAbsent(previous, value) : value });
		} else if (mode === "restore" && previous && Object.keys(previous).length) delete agent[key];
	}
	if (Object.keys(agent).length) result.agent = agent;
	else if (local.agent && Object.keys(local.agent).length) delete result.agent;
	return result;
}

interface PlanInput {
	incoming: StagedRecord[];
	local: StagedRecord[];
	dir: string;
	mode: Mode;
	enablePrompts: boolean;
	warnings: string[];
}

export async function planPreferences(args: PlanInput): Promise<{
	changes: StagedRecord[]; sections: string[]; prompts: ImportReview["prompts"];
}> {
	const { dir, mode, warnings, enablePrompts } = args;
	const incoming = index(args.incoming), local = index(args.local);
	const changes: StagedRecord[] = [], prompts: ImportReview["prompts"] = [];
	const changed = new Set<string>();
	const themes = await planThemes(incoming.themes, local.themes, changes, warnings);
	if (changes.length) changed.add("appearance");
	for (const [kind, record] of incoming.plugins) {
		const settings = await pluginSettings(record), existing = local.plugins.get(kind);
		if (existing && (mode === "merge" || isDeepStrictEqual(await pluginSettings(existing), settings))) continue;
		changes.push(await stage(dir, kind, "", JSON.stringify(settings)));
	}
	const known = await knownPrompts(incoming.prompts, warnings);
	if (incoming.settings || known.size) {
		const previous = await destination(local.settings);
		let next = { ...previous };
		const settings = incoming.settings && await project(incoming.settings, true, warnings);
		if (settings) {
			mapTheme(settings, themes, warnings);
			planModels(settings, previous, mode, warnings);
			next = planDelta(previous, settings, mode);
		}
		const switches = settings?.agent?.prompts;
		for (const id of Object.keys(switches ?? {})) {
			valid(isValidSegmentPath(id));
			if (!known.has(id)) warnings.push("Skipped a prompt switch without a supported override.");
		}
		for (const [id, content] of known) {
			const record = incoming.prompts.get(id)!, existing = local.prompts.get(id);
			const same = existing?.sha256 === record.sha256;
			const requested = switches?.[id] === true, active = previous.agent?.prompts?.[id];
			if (existing && mode === "merge" && (!same || active !== undefined)) {
				if (!same || requested !== (active === true)) warnings.push(`Kept destination prompt and switch for ${id}.`);
				continue;
			}
			prompts.push({ id, text: content, enabled: requested });
			if (!same) {
				changes.push(record);
				changed.add("agent");
			}
			// Even a destination orphan ON bit must not activate new text.
			const consent = enablePrompts && !(mode === "merge" && active === false);
			const enabled = requested && (consent || (same && active === true));
			if (enabled !== (active === true) || (active === undefined && switches?.[id] === false)) {
				next.agent = { ...next.agent, prompts: { ...next.agent?.prompts, [id]: enabled } };
			}
		}
		if (!isDeepStrictEqual(previous, next)) {
			for (const section of sections) if (!isDeepStrictEqual(previous[section], next[section])) changed.add(section);
			changes.push(await stage(dir, "settings", "", JSON.stringify(next, null, "\t")));
		}
	}
	return { changes, sections: [...changed], prompts };
}
