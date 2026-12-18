# Hosted mode (multi-user)

Hosted mode runs one LearnHarness process for many signed-in users behind an
OpenID Connect provider (Keycloak, or any OIDC issuer). It is **off** unless
`LH_OIDC_ISSUER` is set; the desktop app and plain `next dev` are unchanged.

This guide follows the repository source. The decisive proofs are the tests
named under [Verification](#verification).

## Enabling it

| Variable | Meaning |
|---|---|
| `LH_OIDC_ISSUER` | **Required.** The issuer URL (Keycloak: `https://host/realms/<realm>`). `http` is accepted only for a local development provider. Setting it turns hosted mode on. |
| `LH_OIDC_CLIENT_ID` | **Required.** The OIDC client this app authenticates as. |
| `LH_OIDC_CLIENT_SECRET` | Optional; a confidential client needs it. |
| `LH_OIDC_STATE_KEY` | Optional: base64 of 32 bytes. Set the **same** value on every replica so one replica can open the login another started. Unset, each process uses its own random key. |
| `LH_COOKIE_INSECURE=1` | Dev only: drop `Secure` from cookies, for a plain-http local provider. |
| `LH_ALLOWED_HOSTS` | The public host name, when the app is reached behind a proxy under a name that is not `localhost` or an IP. |
| `LH_HOSTED_FOLDERS` | Optional: comma-separated learner-source folders the operator shares with everyone (`~`/absolute, resolved against the **server** user's home). Unset means no learner-file access for anyone. |
| `LH_DEFAULT_QUIZZING` | Set to `free` to default both tutors to Free recall instead of Multiple choice. A learner's choice in Settings → Agent → Tools → Quizzing always takes precedence. Ignored outside hosted mode. |
| `LH_DATA_DIR` | The data root. Each user's records live under `users/<sub>/`. |

A half-configuration fails loudly at the first request: if `LH_OIDC_ISSUER` is
set but `LH_OIDC_CLIENT_ID` is missing or the issuer is not an absolute URL,
the process throws rather than serving anyone without a gate.

### The provider client

Create an OIDC client with the Authorization Code + PKCE flow and **one** redirect
URI: `https://<app-host>/api/auth/callback`. The app accepts only that exact
path. Leave refresh tokens enabled for this client. When the ID token expires,
LearnHarness uses the provider's refresh grant before handling the original
request, including answer submissions. Concurrent requests share one renewal.
You don't need to extend the ID-token lifetime or request offline access. Without a refresh
grant, signing in again is required when the ID token expires.

## How a request is gated

`proxy.ts` gates pages and API requests. The streamed plugin document route
applies the same checks in its handler so the upload body stays intact.

1. The three auth routes (`/api/auth/login`, `/callback`, `/logout`) are public.
2. Every other request must carry a verified session cookie (`lh_session`). For
   renewable sessions this is an opaque, persistent handle, valid for at most
   30 days with a seven-day idle limit. Shorter provider limits still apply.
   Without a refresh grant the cookie holds the provider's ID token, verified
   against its JWKS, and expires with it.
3. An anonymous `/api` request gets `401 {"error":"Not signed in"}`; an anonymous
   page request is redirected to the login route, remembering where it was going.
4. A signed-in request is handed to the handler with the user's identity in
   `x-lh-user*` headers. The proxy **strips** any client-supplied values of these
   headers first, so a handler can trust them.

Two failure modes are kept strictly apart:

- an **invalid session** or **rejected refresh grant** means *signed out*;
- an **unreachable** identity provider means `503`, never "signed out" — an
  outage must not appear to every user as being logged out.

LearnHarness checks the session during active use and when you return to a
tab. If you need to sign in again, an idle page returns to the same URL after
sign-in. If there's unsaved work, keep the original tab open and use **Sign in**.
The sign-in window closes automatically. If popups are blocked, use **Open a
sign-in tab**. LearnHarness verifies the account and checks what was saved
before enabling input. Signing in never resends your answer.

## What each user owns

Each user's records live under `<LH_DATA_DIR>/users/<sub>/`, laid out exactly
like the single-user data directory: sessions, the knowledge graph, settings,
`auth.json` (provider keys), themes, prompt overrides, jobs, plugin packages,
plugin data and debug artifacts. A subject becomes a directory name only if it
is plainly safe (`[A-Za-z0-9_-]{1,128}`); anything else is hashed.

Users control their preferences and plugins. Without an operator policy they
also choose models and supply their own provider keys.
Any authenticated realm user gets a workspace on first visit.

### Provider keys never cross users

One process shares one `process.env`, so in hosted mode a user's saved keys are
**never** written to it and it is **never** read for them. Each user gets their
own model collection whose key resolution reads only that user's `auth.json`.
A key saved by user A is invisible to user B's turns by construction, even if
the operator's environment happens to export a variable of the same name.

**ChatGPT sign-in is not available in hosted mode.** pi-ai binds one fixed
loopback callback port per process for it, so concurrent sign-ins would
collide. GitHub Copilot and Grok use device codes and keep working.

### Learner files

The read-only file tools run as the **server** user. In hosted mode the per-user
"File access" setting is ignored and its editor is hidden: only the operator's
`LH_HOSTED_FOLDERS` are readable, and nothing else. The whole `users/` root is
refused to the file tools except the calling user's own directory — checked on
the canonical path, so a symlink cannot reach around it.

## Operator-defined shared inference

Without an operator policy, hosted mode is pure BYOK: each user brings their own
keys. To give every user working models with no setup, place
`operator-models.json` at the root of `LH_DATA_DIR` (process-wide, never under a
user). It is re-read on every use, so an edit applies without a restart.

```json
{
	"version": 1,
	"endpoints": [
		{ "id": "proxy", "label": "Team models", "type": "litellm",
			"baseUrl": "https://llm.example.com", "apiKeyEnv": "OPERATOR_LITELLM_KEY" },
		{ "id": "local", "label": "Local vLLM", "type": "openai-compatible",
			"baseUrl": "http://10.0.0.5:8000", "apiKeyEnv": "OPERATOR_LOCAL_KEY",
			"models": [ { "id": "qwen3-32b", "reasoning": true, "cost": { "input": 0.1, "output": 0.2, "cacheRead": 0, "cacheWrite": 0 } } ] }
	],
	"slots": { "strong": { "endpoint": "proxy", "id": "claude-sonnet-4", "thinkingLevel": "high" },
		"cheap": { "endpoint": "local", "id": "qwen3-32b" },
		"vision": { "endpoint": "proxy", "id": "claude-sonnet-4" } },
	"allowUserModels": true
}
```

- **Two backend types.** `litellm` discovers chat models visible to the virtual
  key at `/v1/model/info`. An optional `models` list narrows those results by ID;
  without a list, newly available models appear on catalog refresh (five-minute
  cache). `openai-compatible` requires an explicit `models` list. Costs are USD
  per million tokens.
- **Keys stay in the environment.** `apiKeyEnv` is the *name* of a variable the
  operator sets; the value is never written to the policy file, to any user's
  `auth.json`, or sent to a browser. A policy is invalid if an `apiKeyEnv` is a
  name a user can set, or an endpoint `id` collides with a built-in provider.
- **Slots.** `strong` is the conversation default, `cheap` covers tasks like
  graph extraction and research, and `vision` covers visuals and PDF reading.
  Set all three. Shared defaults do not overwrite personal settings.
- **`allowUserModels`** controls selection for everyone:
  - `true` (default): users may choose their own providers and models. Operator
    slots fill gaps in their settings.
  - `false`: pin the three operator slots, including thinking levels. Existing
    session, role and user choices are ignored. Model changes return `403`.
    Plugin model and thinking pickers are disabled. Flashcards generation
    follows the cheap slot, retaining saved overrides for use if unlocked.
  - `"shared-only"`: let users pick only from operator endpoints. Personal
    providers are excluded. Saved selections outside the allowed catalog fall
    back to the appropriate shared slot without rewriting the record.

  Use a dedicated virtual key with its own model permissions and budget. On
  NixOS set `services.learnharness.operatorModelsFile` to the policy and
  `services.learnharness.operatorKeyFiles.OPERATOR_LITELLM_KEY` to the runtime
  secret path, not the value. Restart the service after rotating credentials.
- **Invalid file = loud failure.** A malformed policy throws with the reason
  rather than silently falling back to BYOK. A *missing* file is the valid
  "hosted BYOK" configuration.

## Accepted risks

These are deliberate owner decisions, stated plainly rather than hidden:

- **Plugins run in-process as the server user.** Each user has their own plugin
  host (packages, enablement and data), but plugin *code* a user installs
  executes in the shared process. A malicious plugin is a compromise of the
  whole process, not just its installer. Treat plugin installation as a
  privilege you grant only to trusted users.
- **One replica is assumed.** Turn liveness, job queues and the event bus are
  process-local. Several replicas need a shared `LH_DATA_DIR`, a shared
  `LH_OIDC_STATE_KEY`, and sticky sessions; in-flight state does not span replicas.
- **After a restart, in-flight work resumes per user.** At boot the server sweeps
  every user's directory and re-runs orphaned background jobs in that user's own
  scope, so a user who does not come back is still recovered. A turn that was
  mid-stream is not replayed: the write-ahead record and the liveness TTL recover
  it on that user's next visit, exactly as in single-user mode.
- **The privacy boundary is the user's root directory, not each file.** Each
  user's root is created `0700` so no other OS user can enter it; files inside
  keep the process umask (typically `644`). The app does not defend against the
  service account's own user reading the data directory.
- **Renewable sign-ins survive restarts.** Keep the private `.hosted-sessions`
  directory under `LH_DATA_DIR` out of learner shares. The browser handle and
  configured state key (or client secret if no state key is set) protect these
  records. Rotating that key requires a fresh sign-in. On shared devices,
  sign out explicitly rather than just closing the browser.

## Verification

| Concern | Test |
|---|---|
| The gate: 401s, redirects, header stripping, public auth routes, IdP outage | `tests/hosted-gate.test.ts` |
| Token verification and the error law, nonce/azp, the login cookie | `tests/oidc.test.ts` |
| Session expiry in the browser | `tests/session-expiry.test.ts` |
| Per-user data roots, stores, turn liveness, event bus, plugin hosts, worker activity | `tests/user-isolation.test.ts` |
| Provider keys: the store, the auth context, and the key on the wire | `tests/hosted-keys.test.ts` |
| Learner-file isolation and the operator folders | `tests/file-tool-isolation.test.ts` |
| The operator policy: schema, validation, slot composition | `tests/operator-models.test.ts` |
| Operator models end to end: 403 on managed selection, effective slots, the catalog | `tests/operator-model-selection.test.ts` |
| Provider login, renewal on submission, rotation, expiry and logout | `tests/hosted-e2e.test.ts` |
| Answer drafts and reconciliation after sign-in | `tests/session-core.test.ts` |

Desktop and plain-dev behavior is pinned by the pre-existing suite
(`tests/browser-api-access.test.ts`, `tests/desktop-api.test.ts`), which must
keep passing unchanged.
