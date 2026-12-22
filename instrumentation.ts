/** Plugins use the documented per-server initialization hook. A plugin failure
 * must not prevent access to existing learning data or teaching/practice.
 *
 * HOSTED MODE: plugin hosts are PER USER (src/server/plugins.ts), created
 * lazily inside each user's first request that needs one — there is no
 * single user to initialize at boot, so the eager warm-up is skipped there.
 * The model-catalog overlay is process-wide (not user data) and still loads,
 * and the stale-job recovery sweep runs once for EVERY user, so a crash mid-
 * turn is recovered even for users who never come back. */
export async function register() {
	if (process.env.NEXT_RUNTIME === "nodejs") {
		// Node's 250 ms per-address default abandons slow IPv4 connects on DNS64 networks with no IPv6 route.
		(await import("node:net")).setDefaultAutoSelectFamilyAttemptTimeout(2000);
		// Node-only filesystem recovery must not enter the Edge instrumentation bundle.
		const { recoverArchiveOwners } = await import('./src/server/learning-archives/recovery.ts');
		if (!await recoverArchiveOwners()) return;
		const { initializeModelCatalog } = await import("./src/server/remote-model-catalog.ts");
		initializeModelCatalog();
		const { initializeSessionSync } = await import('./src/server/session-sync/runner.ts');
		if (process.env.LH_OIDC_ISSUER !== undefined) {
			const { recoverAllUsers } = await import("./src/server/jobs.ts");
			try { recoverAllUsers(); }
			catch (error) { console.error("[jobs] boot recovery failed; it will retry on each user's next visit:", error); }
			await initializeSessionSync();
			return;
		}
		const { initializePlugins } = await import("./src/server/plugins.ts");
		try { await initializePlugins(); }
		catch (error) { console.error("[plugins] Initialization failed; plugin management will report the error:", error); }
		await initializeSessionSync();
	}
}
