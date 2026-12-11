/**
 * GET /api/settings — THE user settings record (settings-storage wave,
 * 2026-09-19): the whole delta record at data/settings.json (config.
 * SETTINGS_FILE, via the SettingsStore port). Non-secret by construction —
 * secrets live in auth.json / .env.local and never enter this record.
 *
 *   GET → 200 {settings} (the sanitized delta record — absent keys mean
 *         "factory default", never guessed server-side) or 200
 *         {settings: null} on first boot.
 *
 * Section writes go through PUT /api/settings/[section]; the chat defaults
 * also remain writable via the legacy /api/settings/defaults alias.
 * Resolution to concrete values is the client's/core's job
 * (core/settings-resolution.ts resolveSettings — browser-safe).
 */

import { settingsStore, fileAccessConfigurationError, hostedMode, modelSelectionManaged, withUser } from "@/src/server";

export const dynamic = "force-dynamic";

async function GET_handler() {
	const fileAccessError = fileAccessConfigurationError();
	// Deployment facts the dialog needs (both are static for the process, never
	// part of the user's record): hosted mode hides the learner-folder editor,
	// and an operator policy with allowUserModels:false disables model selection.
	const managed = modelSelectionManaged();
	return Response.json({
		settings: settingsStore.readSettings(),
		...(fileAccessError ? { fileAccessError } : {}),
		...(hostedMode() ? { fileAccessManaged: true } : {}),
		...(managed ? { modelSelectionManaged: true } : {}),
	});
}

// Hosted mode: each handler runs inside the request's user scope (withUser
// reads the identity the proxy verified). Inert outside hosted mode.
export const GET = withUser(GET_handler);
