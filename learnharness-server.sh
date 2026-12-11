#!/bin/sh
# Next standalone server for LearnHarness (browser mode, no Electron shell).
#
# The app's defaults put data/ and auth.json next to server.js, which is
# read-only in the store, so point them at XDG dirs unless already set.
# Browser mode has no API auth, so bind to loopback like the Electron shell
# does; set LH_HOST to expose it elsewhere. HOSTNAME is not honoured here
# because most shells export it as the machine name.
#
# HOSTED MODE (many signed-in users behind an OpenID Connect provider): set
# LH_OIDC_ISSUER and LH_OIDC_CLIENT_ID (see docs/hosted-mode.md). Then bind to
# the address your reverse proxy reaches (LH_HOST) and list the public name in
# LH_ALLOWED_HOSTS. Each user's records and keys live under
# $LH_DATA_DIR/users/<sub>/; there is no shared auth.json.
data_home="${XDG_DATA_HOME:-$HOME/.local/share}/learnharness"
export LH_DATA_DIR="${LH_DATA_DIR:-$data_home/data}"
if [ -n "$LH_OIDC_ISSUER" ]; then
	# Hosted: there is no single-user auth file. One shared file would be one
	# shared secret; user keys are per-user files the app places itself.
	unset LH_AUTH_FILE
else
	export LH_AUTH_FILE="${LH_AUTH_FILE:-$data_home/auth.json}"
fi
export HOSTNAME="${LH_HOST:-127.0.0.1}"
export PORT="${PORT:-3000}"
export NEXT_TELEMETRY_DISABLED=1
# LiteLLM proxy: LITELLM_BASE_URL plus LITELLM_API_KEY, or a key file.
if [ -z "$LITELLM_API_KEY" ] && [ -n "$LITELLM_API_KEY_FILE" ]; then
	LITELLM_API_KEY="$(tr -d '[:space:]' < "$LITELLM_API_KEY_FILE")" || exit 1
	export LITELLM_API_KEY
fi
# Operator inference keys (hosted mode): for each "NAME=/path" in
# LH_OPERATOR_KEY_FILES, read the file into $NAME unless NAME is already set.
# Lets a service manager hand over secrets as files (systemd LoadCredential)
# without putting them on the command line or in the unit's environment.
# A variable cannot be set indirectly in POSIX sh without `eval`, so the NAME
# is validated to an environment-variable shape before it is ever evaluated.
for entry in $LH_OPERATOR_KEY_FILES; do
	operator_name="${entry%%=*}"
	operator_file="${entry#*=}"
	case "$operator_name" in
		*[!A-Za-z0-9_]* | [0-9]* | "")
			echo "learnharness-server: LH_OPERATOR_KEY_FILES entries must be NAME=/path with NAME a variable name (got: $entry)" >&2
			exit 1
			;;
	esac
	if [ "$operator_name" = "$entry" ]; then
		echo "learnharness-server: LH_OPERATOR_KEY_FILES entry is not NAME=/path: $entry" >&2
		exit 1
	fi
	if [ -z "$(printenv "$operator_name" 2>/dev/null)" ]; then
		operator_value="$(tr -d '[:space:]' < "$operator_file")" || exit 1
		export "$operator_name=$operator_value"
	fi
done
# Headless renders (figures, demo verification) use puppeteer, which in
# browser mode needs a Chrome; default to the packaged Chromium.
export CHROME_PATH="${CHROME_PATH:-@chromium@}"
mkdir -p "$LH_DATA_DIR"
if [ -n "$LH_AUTH_FILE" ]; then mkdir -p "$(dirname "$LH_AUTH_FILE")"; fi
if [ -n "$LH_OIDC_ISSUER" ]; then
	echo "LearnHarness: http://$HOSTNAME:$PORT (hosted, data: $LH_DATA_DIR)" >&2
else
	echo "LearnHarness: http://$HOSTNAME:$PORT (data: $LH_DATA_DIR)" >&2
fi
exec @node@ --require @shutdown@ @app@/server.js "$@"
