{
	description = "LearnHarness - an agent harness for learning";

	inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

	outputs =
		{ self, nixpkgs }:
		let
			systems = [
				"x86_64-linux"
				"aarch64-linux"
			];
			forEachSystem = nixpkgs.lib.genAttrs systems;
			pkgsFor = forEachSystem (system: import nixpkgs { inherit system; });

			version = (builtins.fromJSON (builtins.readFile ./package.json)).version;

			# Every directory under plugins/ is its own npm project with its own
			# lockfile. `npm run build` bundles the core ones (core-plugins.json)
			# and typechecks all of them, so each needs its dependencies.
			pluginDepsHashes = {
				coding-questions = "sha256-95Q9fjKMj4Whb2c17xOyFXgJc4rd/eYbA0ALEMHvr0E=";
				drawing-pad = "sha256-q0w82niZmMYY21blDGJNpov0Lq+SNAwBQbbzlGIvMuM=";
				flashcards = "sha256-AGjSn0TFK8jx3VpgAROg9fjhZ7gT6CKBD6vr+FbZJKE=";
				rich-code-blocks = "sha256-gEwEhb25vbkUqsSOJKcgb5479wFNywDYa/gGDCtdCX8=";
				session-notes = "sha256-W4oppYORePRse7WtIrqWjE17CpvBDW0CyoluqXjavso=";
				ui-showcase = "sha256-5XamB3opQHjtcs5s52dYw2DDuxxugClZyJxrAQDCKnk=";
			};

			mkPluginDeps =
				pkgs:
				builtins.mapAttrs (
					id: hash:
					pkgs.fetchNpmDeps {
						name = "learnharness-plugin-${id}-npm-deps";
						src = pkgs.lib.fileset.toSource {
							root = ./plugins + "/${id}";
							fileset = pkgs.lib.fileset.unions [
								(./plugins + "/${id}/package.json")
								(./plugins + "/${id}/package-lock.json")
							];
						};
						inherit hash;
					}
				) pluginDepsHashes;

			mkPackage =
				pkgs:
				pkgs.buildNpmPackage {
					pname = "learnharness-unwrapped";
					inherit version;

					# Keep build outputs and nix-only files out of the source so
					# editing packaging does not invalidate the npm build. Generated
					# dist/ is dropped at the root and in plugins/, but the prebuilt
					# examples/plugins/*/dist are tracked inputs of the build.
					src = pkgs.lib.cleanSourceWith {
						src = ./.;
						filter =
							path: _type:
							let
								base = baseNameOf path;
								rel = pkgs.lib.removePrefix (toString ./. + "/") (toString path);
							in
							!(builtins.elem base [
								".next"
								"node_modules"
								".sdk"
								"result"
							])
							&& !(builtins.elem rel [
								"dist"
								"core-plugins"
								"flake.nix"
								"flake.lock"
								"learnharness-server.sh"
								"learnharness-shutdown.cjs"
							])
							&& !(base == "dist" && pkgs.lib.hasPrefix "plugins/" rel);
						name = "learnharness-source";
					};

					nodejs = pkgs.nodejs_26;
					npmDepsHash = "sha256-v5aAqfHuXEJKQApZJtFP59Z+5puOs1amR8IfL8pWGGQ=";
					npmFlags = [ "--ignore-scripts" ];

					env.NEXT_TELEMETRY_DISABLED = "1";

					# next/font/google downloads fonts at build time; swap to
					# next/font/local with the vendored woff2 files (same latin
					# subsets) so the build is hermetic. See nix/fonts/.
					postPatch = ''
						substituteInPlace app/layout.tsx \
							--replace-fail \
								'import { JetBrains_Mono, Source_Sans_3 } from "next/font/google";' \
								'import localFont from "next/font/local";' \
							--replace-fail \
								'const ui = JetBrains_Mono({ subsets: ["latin"], variable: "--font-jetbrains" });' \
								'const ui = localFont({ src: [{ path: "../nix/fonts/JetBrainsMono-latin.woff2" }, { path: "../nix/fonts/JetBrainsMono-latin-ext.woff2" }], variable: "--font-jetbrains" });' \
							--replace-fail \
								'const prose = Source_Sans_3({ subsets: ["latin"], variable: "--font-sans3" });' \
								'const prose = localFont({ src: [{ path: "../nix/fonts/SourceSans3-latin.woff2" }, { path: "../nix/fonts/SourceSans3-latin-ext.woff2" }], variable: "--font-sans3" });'
					'';

					# The offline equivalent of `npm run plugins:setup`: generate each
					# plugin's local type SDK where it has one (its lockfile links
					# .sdk), then install its locked dependencies from its own cache.
					preBuild = pkgs.lib.concatStrings (
						pkgs.lib.mapAttrsToList (id: deps: ''
							if grep -q '"sdk":' plugins/${id}/package.json; then
								npm --prefix plugins/${id} run sdk
							fi
							npmRoot=plugins/${id} npmDeps=${deps} npmConfigHook
						'') (mkPluginDeps pkgs)
					);

					# `npm run build` (core plugin bundles, the authoring skill, then
					# next build) runs via npmBuildHook. build-server.mjs then copies
					# public/, .next/static and core-plugins/ into the standalone tree
					# and refuses to continue if data/ or dev secrets were traced in.
					postBuild = ''
						node scripts/build-server.mjs
					'';

					installPhase = ''
						runHook preInstall

						mkdir -p $out/lib/learnharness
						cp -r .next/standalone/. $out/lib/learnharness/

						runHook postInstall
					'';

					meta = {
						description = "LearnHarness standalone Next server tree (unwrapped)";
						homepage = "https://github.com/amosblomqvist/learnharness";
						license = pkgs.lib.licenses.agpl3Only;
						platforms = systems;
					};
				};

			# The launcher is a separate derivation so changing it (or its
			# runtime deps) never re-runs next build.
			mkLauncher =
				pkgs: app:
				pkgs.runCommand "learnharness-${version}"
					{
						passthru.unwrapped = app;
						meta = app.meta // {
							description = "An agent harness for learning: adaptive teaching, practice, and a persistent knowledge graph";
							mainProgram = "learnharness-server";
						};
					}
					''
						mkdir -p $out/bin
						substitute ${./learnharness-server.sh} $out/bin/learnharness-server \
							--replace-fail '@node@' '${pkgs.nodejs_26}/bin/node' \
							--replace-fail '@app@' '${app}/lib/learnharness' \
							--replace-fail '@shutdown@' '${./learnharness-shutdown.cjs}' \
							--replace-fail '@chromium@' '${pkgs.chromium}/bin/chromium'
						chmod +x $out/bin/learnharness-server
					'';
		in
		{
			packages = forEachSystem (system: {
				default = self.packages.${system}.learnharness;
				learnharness-unwrapped = mkPackage pkgsFor.${system};
				learnharness = mkLauncher pkgsFor.${system} self.packages.${system}.learnharness-unwrapped;
			});

			devShells = forEachSystem (system: {
				default = pkgsFor.${system}.mkShell {
					# Chromium: headless renders (figures, demo verification) and the
					# browser-mode tests need one. Setting CHROME_PATH here means
					# `nix develop` + `npm run dev` finds a browser with no manual setup.
					packages = [ pkgsFor.${system}.nodejs_26 pkgsFor.${system}.chromium ];
					NEXT_TELEMETRY_DISABLED = "1";
					CHROME_PATH = "${pkgsFor.${system}.chromium}/bin/chromium";
				};
			});

			checks = forEachSystem (
				system:
				let
					pkgs = pkgsFor.${system};
					pkg = self.packages.${system}.learnharness;
				in
				{
					# Boot the packaged server against a throwaway data dir and prove
					# the page and one of its static chunks both answer 200.
					server-boots =
						pkgs.runCommand "learnharness-server-boots"
							{
								nativeBuildInputs = [
									pkg
									pkgs.curl.bin
									pkgs.gnugrep
								];
							}
							''
								export LH_DATA_DIR=$(mktemp -d)
								export LH_AUTH_FILE=$(mktemp -d)/auth.json
								export HOME=$(mktemp -d)
								PORT=3111 learnharness-server &
								pid=$!
								trap 'kill $pid 2>/dev/null || true' EXIT
								for i in $(seq 1 60); do
									if curl -sf -o page.html http://127.0.0.1:3111/; then
										chunk=$(grep -oE '/_next/static/[^"]+\.js' page.html | head -n1)
										echo "fetching $chunk"
										curl -sf -o /dev/null "http://127.0.0.1:3111$chunk"
										touch $out
										exit 0
									fi
									sleep 0.5
								done
								echo "server never answered on :3111"
								exit 1
							'';
				}
			);
			nixosModules.default =
				{ lib, config, pkgs, ... }:
				with lib;
				let
					cfg = config.services.learnharness;
					package = self.packages.${pkgs.system}.learnharness;
					# Expand the systemd credential directory in the wrapper, not Environment=.
					stateCredential = "lh-oidc-state-key";
					operatorNames = attrNames cfg.operatorKeyFiles;
					needsWrapper = cfg.oidcClientSecretFile != null || cfg.oidcStateKeyFile != null || operatorNames != [ ];
					readCredential = name: ''"$(tr -d '[:space:]' < "$CREDENTIALS_DIRECTORY/${name}")"'';
					wrapper = pkgs.writeShellScript "learnharness-hosted" ''
						set -eu
						${optionalString (cfg.oidcClientSecretFile != null) "export LH_OIDC_CLIENT_SECRET=${readCredential "oidc-client-secret"}"}
						${optionalString (cfg.oidcStateKeyFile != null) "export LH_OIDC_STATE_KEY=${readCredential stateCredential}"}
						${concatMapStringsSep "\n" (name: "export ${name}=${readCredential name}") operatorNames}
						exec ${package}/bin/learnharness-server
					'';
					execStart = if needsWrapper then wrapper else "${package}/bin/learnharness-server";
				in
				{
					options.services.learnharness = {
						enable = mkEnableOption "LearnHarness (hosted, multi-user)";

						package = mkOption {
							type = types.package;
							default = package;
							description = "The LearnHarness package to run.";
						};

						host = mkOption {
							type = types.str;
							default = "127.0.0.1";
							description = "Address to bind. Keep it loopback behind a reverse proxy.";
						};

						port = mkOption {
							type = types.port;
							default = 3000;
							description = "Port to bind.";
						};

						dataDir = mkOption {
							type = types.path;
							default = "/var/lib/learnharness";
							description = "Process-wide data root. Each user's records live under users/<sub>/.";
						};

						oidcIssuer = mkOption {
							type = types.str;
							example = "https://idp.example.com/realms/lh";
							description = "OIDC issuer URL. Setting it turns hosted mode on.";
						};

						oidcClientId = mkOption {
							type = types.str;
							example = "learnharness";
							description = "OIDC client id. The client's redirect URI must be <origin>/api/auth/callback.";
						};

						oidcClientSecretFile = mkOption {
							type = types.nullOr types.path;
							default = null;
							description = "File holding the OIDC client secret (a confidential client). Null for a public client.";
						};

						oidcStateKeyFile = mkOption {
							type = types.nullOr types.path;
							default = null;
							description = "File holding base64 of 32 bytes to seal login transactions. Share it across replicas; each replica generates its own otherwise.";
						};

						operatorModelsFile = mkOption {
							type = types.nullOr types.path;
							default = null;
							description = "The operator model policy (operator-models.json), installed into the data root. Null: hosted BYOK, no shared inference.";
						};

						operatorKeyFiles = mkOption {
							type = types.addCheck (types.attrsOf (types.either types.path types.str))
								(files: all (name: builtins.match "[A-Z][A-Z0-9_]{0,63}" name != null) (attrNames files));
							default = { };
							example = { OPERATOR_LITELLM_KEY = "/run/keys/litellm"; };
							description = "Operator inference keys by environment-variable NAME → file. Each becomes a systemd credential the launcher reads.";
						};

						allowedHosts = mkOption {
							type = types.listOf types.str;
							default = [ ];
							example = [ "learn.example.com" ];
							description = "Public host names the app may be addressed by (LH_ALLOWED_HOSTS), for a reverse proxy.";
						};

						hostedFolders = mkOption {
							type = types.nullOr types.str;
							default = null;
							description = "LH_HOSTED_FOLDERS: comma-separated learner-source folders shared with every user.";
						};

						environment = mkOption {
							type = types.attrsOf types.str;
							default = { };
							description = "Extra environment variables. Never put secrets here: use the *File options.";
						};
					};

					config = mkIf cfg.enable {
						# The policy is read from <dataDir>/operator-models.json. Install the
						# operator's copy there, so changing it is a declarative update.
						systemd.tmpfiles.rules = mkIf (cfg.operatorModelsFile != null) [
							"L+ ${cfg.dataDir}/operator-models.json - - - - ${cfg.operatorModelsFile}"
						];

						systemd.services.learnharness = {
							description = "LearnHarness (hosted, multi-user)";
							wantedBy = [ "multi-user.target" ];
							after = [ "network.target" ];
							# Headless renders (figures, demo verification) need a Chromium on
							# PATH for the launcher's CHROME_PATH default to resolve.
							path = [ pkgs.chromium ];
							serviceConfig = {
								ExecStart = execStart;
								DynamicUser = true;
								StateDirectory = mkIf (cfg.dataDir == "/var/lib/learnharness") "learnharness";
								ReadWritePaths = [ cfg.dataDir ];
								Environment = [
									"LH_HOST=${cfg.host}"
									"PORT=${toString cfg.port}"
									"LH_DATA_DIR=${cfg.dataDir}"
									"LH_OIDC_ISSUER=${cfg.oidcIssuer}"
									"LH_OIDC_CLIENT_ID=${cfg.oidcClientId}"
								] ++ (optional (cfg.allowedHosts != [ ]) "LH_ALLOWED_HOSTS=${concatStringsSep "," cfg.allowedHosts}")
									++ (optional (cfg.hostedFolders != null) "LH_HOSTED_FOLDERS=${cfg.hostedFolders}")
									++ (mapAttrsToList (name: value: "${name}=${value}") cfg.environment);
								LoadCredential = (optional (cfg.oidcClientSecretFile != null) "oidc-client-secret:${cfg.oidcClientSecretFile}")
									++ (optional (cfg.oidcStateKeyFile != null) "${stateCredential}:${cfg.oidcStateKeyFile}")
									++ (map (name: "${name}:${cfg.operatorKeyFiles.${name}}") operatorNames);
							};
						};
					};
				};
		};
}
