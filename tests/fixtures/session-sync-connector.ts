// A plain-web installation behind NAT. IPC only drives its browser controls;
// nothing listens for peer traffic here. The parent supplies an isolated env.
import { readFileSync } from "node:fs";
import { Server, type LookupFunction } from "node:net";
import { fetch as undiciFetch } from "undici";

const destination = process.argv[2];
if (!destination || !process.send || !process.env.LH_DATA_DIR || !process.env.LH_AUTH_FILE) throw Error("Missing connector fixture setup");
Server.prototype.listen = () => { throw Error("A connector cannot open a listener"); };
globalThis.fetch = async () => { throw Error("Unexpected connector network request"); };

// Install the no-listener guard before loading the app and the test dispatcher
// before the route barrel can initialize any sync machinery.
const { createAddressCheckedAgent, safeFetchOverride } = await import("../../src/agent/tools/safe-fetch.ts");
const lookup: LookupFunction = (_host, options, callback) => {
	if (options.all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
	else callback(null, "127.0.0.1", 4);
};
const dispatcher = createAddressCheckedAgent(address => address === "127.0.0.1", {
	lookup, ca: readFileSync(new URL("./security-tls/cert.pem", import.meta.url)),
});
safeFetchOverride.current = async (url, init) => {
	if (url !== `${destination}/api/session-sync` || init.method !== "POST" || init.redirect !== "error" ||
		init.credentials !== "omit" || init.cache !== "no-store") throw Error("Unexpected sync request");
	return await undiciFetch(url, { ...(init as object), dispatcher }) as unknown as Response;
};

const { GET, POST } = await import("../../app/api/session-sync/peers/route.ts");
const origin = "http://localhost:3000";
process.on("message", async ({ action }: { action?: object }) => {
	const request = new Request(`${origin}/api/session-sync/peers`, {
		method: action ? "POST" : "GET", headers: { origin, host: "localhost:3000", "content-type": "application/json" },
		body: JSON.stringify(action),
	});
	const response = await (action ? POST : GET)(request);
	const text = await response.text();
	if (text.includes("lhs1_")) throw Error("Credential in connector response");
	process.send!({ status: response.status, body: JSON.parse(text) });
});
process.once("disconnect", () => void dispatcher.close().then(() => process.exit()));
process.send("ready");
