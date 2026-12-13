/**
 * GET /api/settings — THE user settings record (settings-storage wave,
 * 2026-09-19): the whole delta record at data/settings.json (config.
 * SETTINGS_FILE, via the SettingsStore port). Non-secret by construction —
 * secrets live in auth.json / .env.local and never enter this record.
 *
 *   GET → 200 {settings} (the sanitized delta record, null on first boot).
 *         Deployment defaults are returned separately so saving an unrelated
 *         preference cannot turn a default into an explicit choice.
 *
 * Section writes go through PUT /api/settings/[section]; the chat defaults
 * also remain writable via the legacy /api/settings/defaults alias.
 * Resolution to concrete values is the client's/core's job
 * (core/settings-resolution.ts resolveSettings — browser-safe).
 */

import { settingsStore, fileAccessConfigurationError, freeRecallByDefault, hostedMode, loadOperatorModels, withUser } from "@/src/server";

export const dynamic = "force-dynamic";

async function GET_handler() {
	const fileAccessError = fileAccessConfigurationError();
	const selection = loadOperatorModels()?.allowUserModels ?? true;
	return Response.json({
		settings: settingsStore.readSettings(),
		...(fileAccessError ? { fileAccessError } : {}),
		...(hostedMode() ? { fileAccessManaged: true } : {}),
		...(freeRecallByDefault() ? { freeRecallByDefault: true } : {}),
		...(selection === false ? { modelSelectionManaged: true } : {}),
		...(selection !== true ? { sharedProvidersOnly: true } : {}),
	});
}

// Hosted mode: each handler runs inside the request's user scope (withUser
// reads the identity the proxy verified). Inert outside hosted mode.
export const GET = withUser(GET_handler);
