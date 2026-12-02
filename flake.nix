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
				coding-questions = "sha256-qge3Z50q70bjCRgYAnSezG3Jx4y64wvJYepp7511hAM=";
				drawing-pad = "sha256-SbiwseLd9dhSBNDTbr9jfbr6zruoYH5pXUSb2I6roJY=";
				flashcards = "sha256-AGjSn0TFK8jx3VpgAROg9fjhZ7gT6CKBD6vr+FbZJKE=";
				rich-code-blocks = "sha256-2wt84ICmHf7YywZzLQRVswMBg99OAp43nnt9tJZcupw=";
				ui-showcase = "sha256-1Y1dMZIsM/EmInSd5HOFojDNHLAqrhn68bdON5V4Czw=";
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
					npmDepsHash = "sha256-ink0rVziD1xk3dVq9ORWXIe03ISSlpDuBfXtzDBBNbA=";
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
					packages = [ pkgsFor.${system}.nodejs_26 ];
					NEXT_TELEMETRY_DISABLED = "1";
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
		};
}
