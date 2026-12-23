// A plain-web installation behind NAT. IPC drives its controls and saved
// edits; nothing listens for peers here. The parent supplies an isolated env.
import { readFileSync } from "node:fs";
import { watch } from "node:fs/promises";
import { Server, type LookupFunction } from "node:net";
import { fetch as undiciFetch } from "undici";
import type { ChatRecord } from "../../src/core/contracts/chat.ts";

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
const shutdown = new AbortController();
safeFetchOverride.current = async (url, init) => {
	if (url !== `${destination}/api/session-sync` || init.method !== "POST" || init.redirect !== "error" ||
		init.credentials !== "omit" || init.cache !== "no-store") throw Error("Unexpected sync request");
	const signal = init.signal ? AbortSignal.any([init.signal, shutdown.signal]) : shutdown.signal;
	return await undiciFetch(url, { ...(init as object), signal, dispatcher }) as unknown as Response;
};

const { GET, POST } = await import("../../app/api/session-sync/peers/route.ts");
const { chatStore } = await import("../../src/store/chats.ts");
const { graphStore } = await import("../../src/store/graph.ts");
const { archiveDir } = await import("../../src/store/learning-archives/paths.ts");
const { initializeSessionSync, running } = await import("../../src/server/session-sync/runner.ts");
const { subscribe } = await import("../../src/core/event-bus.ts");
const origin = "http://localhost:3000";
const publications: string[] = [];

type Command = { action?: object } | { op: "boot" } | { op: "settled"; peerId: string } | { op: "nodes" }
	| { op: "create"; title: string } | { op: "rename"; id: string; title: string }
	| { op: "save"; id: string; messages: ChatRecord["messages"] };

async function handle(command: Command) {
	if ("op" in command) {
		switch (command.op) {
			case "boot":
				subscribe(({ type }) => {
					if (type === "record-changed" || type === "workspace-imported") publications.push(type);
				});
				await initializeSessionSync();
				return true;
			case "settled":
				// Called only after the relay observed this run. Its final registry
				// publication releases the busy slot before the fs event is delivered.
				if (running(command.peerId)) {
					for await (const { filename } of watch(archiveDir(), { signal: shutdown.signal })) {
						if (filename === "session-sync.json" && !running(command.peerId)) break;
					}
				}
				return publications.splice(0);
			case "nodes": return graphStore.readNodes();
			case "create": return chatStore.createChat(command.title).id;
			case "rename": chatStore.renameChat(command.id, command.title); return true;
			case "save": chatStore.saveMessages(command.id, command.messages); return true;
		}
	}
	const { action } = command;
	const request = new Request(`${origin}/api/session-sync/peers`, {
		method: action ? "POST" : "GET", headers: { origin, host: "localhost:3000", "content-type": "application/json" },
		body: JSON.stringify(action),
	});
	const response = await (action ? POST : GET)(request);
	return { status: response.status, body: await response.json() };
}
process.on("message", async (command: Command) => {
	const result = await handle(command);
	if (JSON.stringify(result).includes("lhs1_")) throw Error("Credential in connector response");
	process.send!(result);
});
process.once("disconnect", async () => {
	shutdown.abort(); // A failed assertion can leave a long poll outstanding.
	await dispatcher.close();
	process.exit();
});
process.send("ready");
