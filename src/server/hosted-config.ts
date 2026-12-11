/**
 * HOSTED MODE (multi-user wave): ON iff LH_OIDC_ISSUER is set. The
 * operator's identity provider configuration — nothing else. Desktop
 * (LH_DESKTOP_SERVER=1 / LH_DESKTOP_API_SECRET) and plain `next dev` never
 * set the issuer and stay on today's path exactly.
 *
 *   LH_OIDC_ISSUER         required — the realm's issuer URL (Keycloak:
 *                          https://host/realms/<realm>); http is allowed
 *                          only for a local development IdP
 *   LH_OIDC_CLIENT_ID      required — the OIDC client this app authenticates as
 *   LH_OIDC_CLIENT_SECRET  optional — confidential clients need it
 *   LH_OIDC_STATE_KEY      optional — base64 of 32 bytes; set it so several
 *                          replicas can verify one another's login
 *                          transactions. Unset: a per-process random key.
 *   LH_COOKIE_INSECURE=1   optional, dev only — drop `Secure` from cookies
 *                          (a plain-http local Keycloak cannot set one)
 *
 * A HALF-configured host fails loudly at the first read rather than
 * silently running as an auth-less server.
 */

export type HostedConfig = {
	issuer: string;
	clientId: string;
	clientSecret?: string;
	/** Fixed — the route below must match the IdP client's redirect URIs. */
	redirectPath: "/api/auth/callback";
	/** Fixed. */
	cookieName: "lh_session";
	cookieSecure: boolean;
	stateKey?: Uint8Array;
};

const INVALID = "LH_OIDC_ISSUER requires a valid LH_OIDC_CLIENT_ID and an absolute issuer URL";

export function hostedConfig(env: Record<string, string | undefined> = process.env): HostedConfig | undefined {
	const issuer = env.LH_OIDC_ISSUER?.trim();
	if (!issuer) return undefined;
	const clientId = env.LH_OIDC_CLIENT_ID?.trim();
	const config: HostedConfig = {
		issuer,
		clientId: clientId ?? "",
		redirectPath: "/api/auth/callback",
		cookieName: "lh_session",
		cookieSecure: env.LH_COOKIE_INSECURE !== "1",
	};
	if (!clientId) throw new Error(INVALID);
	let parsed: URL;
	try {
		parsed = new URL(issuer);
	} catch {
		throw new Error(INVALID);
	}
	if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error(INVALID);
	config.issuer = parsed.href.replace(/\/+$/, "");
	const secret = env.LH_OIDC_CLIENT_SECRET?.trim();
	if (secret) config.clientSecret = secret;
	const stateKey = env.LH_OIDC_STATE_KEY?.trim();
	if (stateKey) {
		const key = Buffer.from(stateKey, "base64");
		if (key.length !== 32) throw new Error("LH_OIDC_STATE_KEY must be the base64 of 32 bytes");
		config.stateKey = new Uint8Array(key);
	}
	return config;
}

export function hostedMode(env: Record<string, string | undefined> = process.env): boolean {
	return Boolean(hostedConfig(env));
}
