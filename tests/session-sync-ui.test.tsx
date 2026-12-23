import React, { act } from "react";
import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { parseHTML } from "linkedom";
import { createRoot } from "react-dom/client";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { SessionSync } from "../components/settings/session-sync.tsx";
import type { SyncDirection, SyncPeerStatus, SyncShareStatus, SyncStatus } from "../src/core/session-sync.ts";
import { installModalDom } from "./modal-dom.ts";

const chats = [
	{ id: "a", title: "Linear algebra", kind: "teach" },
	{ id: "b", title: "Geometry problems", kind: "practice" },
];
const search = "Search sessions to share";
const pairingToken = `lhs1_${"a".repeat(43)}`;

function connector(name: string, allow: SyncDirection): SyncPeerStatus {
	const id = name.toLowerCase();
	return { id, name, role: "connector", origin: `https://${id}.invalid`, allow, automatic: allow, autoOffer: false, autoAccept: "off", shares: [], running: false };
}

async function open(t: TestContext, status: SyncStatus) {
	const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
	const { document, window } = dom;
	Object.defineProperty(document, "visibilityState", { value: "visible" });
	const reads: (AbortSignal | null | undefined)[] = [];
	const posts: Record<string, unknown>[] = [];
	const next: { read?: Promise<Response>; post?: Response | Promise<Response> } = {};
	let requests = 0;
	const globals = {
		React, window, document, HTMLElement: window.HTMLElement, Element: window.Element, IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (url: string, init?: RequestInit) => {
			requests++;
			const method = init?.method ?? "GET";
			if (url === "/api/chats" && method === "GET") return Response.json({ chats });
			assert.equal(url, "/api/session-sync/peers");
			if (method === "POST") {
				const body = JSON.parse(String(init?.body));
				// Check the submitted credential without putting it in assertion diagnostics.
				if ("token" in body) body.token = body.token === pairingToken;
				posts.push(body);
				const response = next.post;
				delete next.post;
				return response ?? Response.json(status);
			}
			assert.equal(method, "GET");
			reads.push(init?.signal);
			const response = next.read;
			delete next.read;
			return response ?? Response.json(status);
		},
	};
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, globals);
	const restore = installModalDom(dom);
	const host = document.getElementById("root")!;
	const root = createRoot(host);
	t.after(async () => {
		await act(async () => root.unmount());
		restore();
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	});
	const find = (name: string) => [...host.querySelectorAll("button")].find(button =>
		button.getAttribute("aria-label") === name || button.textContent?.trim() === name);
	function button(name: string) {
		const control = find(name);
		assert.ok(control, name);
		return control;
	}
	async function click(name: string) {
		const control = button(name);
		assert.ok(!control.disabled && !control.closest("fieldset[disabled]"), `${name} is enabled`);
		await act(async () => control.click());
	}
	const input = (name: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`);
	async function type(name: string, value: string) {
		const field = input(name);
		assert.ok(field && !field.disabled, name);
		await act(async () => {
			field.value = value;
			field.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
	}
	const choice = (title: string) => [...host.querySelectorAll("fieldset label")]
		.find(label => label.textContent?.includes(title))?.querySelector<HTMLInputElement>('input[type="checkbox"]');
	async function check(field: HTMLInputElement | null | undefined) {
		assert.ok(field && !field.disabled && !field.closest("fieldset[disabled]"));
		await act(async () => {
			field.checked = !field.checked; // linkedom's click does not perform native activation.
			field.click();
		});
	}
	const select = (name: string) => host.querySelector<HTMLSelectElement>(`select[aria-label="${name}"]`);
	async function choose(name: string, value: string) {
		const field = select(name);
		assert.ok(field && !field.disabled && field.querySelector(`option[value="${value}"]:not([disabled])`));
		await act(async () => {
			for (const option of field.querySelectorAll("option")) option.toggleAttribute("selected", option.value === value);
			field.dispatchEvent(new window.Event("change", { bubbles: true }));
		});
	}
	const messages = (role: string) => [...host.querySelectorAll(`[role="${role}"]`)].map(el => el.textContent).join(" ");
	await act(async () => root.render(<InteractionLayersProvider><SessionSync /></InteractionLayersProvider>));
	assert.ok(host.querySelector('[data-testid="session-sync"]'));
	assert.equal(button("Session sync").getAttribute("aria-expanded"), "false");
	assert.equal(requests, 0);
	await click("Session sync");
	assert.equal(button("Session sync").getAttribute("aria-expanded"), "true");
	assert.ok(reads.length > 0);
	return { host, reads, posts, next, find, button, click, input, type, choice, check, select, choose, messages };
}

it("keeps a filtered selection through polling, offers only that session and distinguishes pending from linked", async t => {
	t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
	const peer = connector("Alpha", "both");
	const ui = await open(t, { canHost: false, peers: [peer] });
	assert.ok(!ui.find("Select all") && !ui.find("Create token"));
	assert.ok(ui.find("Push") && ui.find("Pull") && ui.find("Sync both ways"));
	assert.ok(ui.button("Offer selected").disabled);
	assert.ok(ui.choice("Linear algebra") && ui.choice("Geometry problems"));
	await ui.type(search, "GEOMETRY");
	assert.ok(!ui.choice("Linear algebra"));
	await ui.check(ui.choice("Geometry problems"));
	await ui.type(search, "");
	peer.lastError = "The peer could not be reached.";
	await act(async () => t.mock.timers.tick(15_000));
	assert.match(ui.messages("alert"), /The peer could not be reached/);
	assert.ok(ui.choice("Geometry problems")?.checked && !ui.choice("Linear algebra")?.checked);
	delete peer.lastError;
	const offer: SyncShareStatus = { offerId: "first", chatId: "b", title: "Geometry problems", source: "connector", state: "offered", present: true };
	peer.shares = [offer];
	await ui.click("Offer selected");
	assert.deepEqual(ui.posts, [{ op: "offer", peerId: peer.id, chatIds: ["b"] }]);
	assert.ok(ui.button("Offer selected").disabled && !ui.choice(offer.title));
	assert.match(ui.host.textContent!, /Pending/);
	assert.ok(ui.find("Withdraw") && !ui.find("Accept") && !ui.find("Stop sharing"));
	peer.shares = [];
	await ui.click("Withdraw");
	assert.deepEqual(ui.posts.at(-1), { op: "stop", peerId: peer.id, offerId: "first" });
	assert.ok(ui.choice(offer.title) && !ui.choice(offer.title)?.checked);
	peer.shares = [{ ...offer, offerId: "second", state: "accepted", lastError: "The workspace is busy." }];
	await ui.click("Refresh");
	assert.match(ui.messages("alert"), /The workspace is busy/);
	assert.ok(!ui.choice(offer.title) && !ui.find("Withdraw"));
	peer.shares = [];
	await ui.click("Stop sharing");
	assert.deepEqual(ui.posts.at(-1), { op: "stop", peerId: peer.id, offerId: "second" });
	await ui.click("Session sync");
	const closed = ui.reads.length;
	await act(async () => t.mock.timers.tick(15_000));
	assert.equal(ui.reads.length, closed);
});

it("discards late reads and clears private selections when switching links", async t => {
	const alpha = connector("Alpha", "both"), beta = connector("Beta", "push");
	const ui = await open(t, { canHost: false, peers: [alpha, beta] });
	await ui.check(ui.choice("Linear algebra"));
	const late = Promise.withResolvers<Response>();
	ui.next.read = late.promise;
	await ui.click("Refresh");
	const signal = ui.reads.at(-1);
	await ui.click("Beta");
	assert.equal(signal?.aborted, true);
	// A transport may already have received a response when cancellation arrives.
	await act(async () => late.resolve(Response.json({ canHost: false, peers: [alpha] })));
	assert.equal(ui.button("Beta").getAttribute("aria-pressed"), "true");
	assert.ok(ui.choice("Linear algebra") && !ui.choice("Linear algebra")?.checked);
	assert.ok(ui.button("Offer selected").disabled && !ui.find("Pull"));
	await ui.check(ui.choice("Geometry problems"));
	await ui.click("Offer selected");
	assert.deepEqual(ui.posts, [{ op: "offer", peerId: beta.id, chatIds: ["b"] }]);
});

it("automatically offers sessions only on the selected sending link without changing its schedule", async t => {
	const alpha = connector("Alpha", "push"), beta = connector("Beta", "pull");
	alpha.automatic = "off";
	const ui = await open(t, { canHost: false, peers: [alpha, beta] });
	const toggle = () => [...ui.host.querySelectorAll("label")].find(label => label.textContent?.includes("Automatically offer all sessions"))?.querySelector("input");
	assert.ok(toggle() && !toggle()!.checked);
	assert.match(ui.host.textContent!, /including imports from other links/);
	await ui.check(ui.choice("Linear algebra"));
	alpha.autoOffer = true;
	alpha.shares = chats.map(chat => ({ offerId: chat.id, chatId: chat.id, title: chat.title, source: "connector", state: "offered", present: true }));
	await ui.check(toggle());
	assert.deepEqual(ui.posts, [{ op: "autoOffer", peerId: alpha.id, enabled: true }]);
	assert.ok(toggle()?.checked && !ui.find("Offer selected") && ui.find("Withdraw"));
	assert.match(ui.host.textContent!, /Turning this off keeps pending offers/);
	await ui.click("Beta");
	assert.equal(toggle(), undefined);
	await ui.click("Alpha");
	assert.ok(toggle()?.checked);
	alpha.autoOffer = false;
	await ui.check(toggle());
	assert.deepEqual(ui.posts.at(-1), { op: "autoOffer", peerId: alpha.id, enabled: false });
	assert.ok(!toggle()?.checked && ui.find("Withdraw") && ui.button("Offer selected").disabled);
	assert.doesNotMatch(ui.messages("alert"), /no longer available/);
});

it("scopes automatic acceptance to the receiving peer and requires extra consent for matching local copies", async t => {
	const alpha = connector("Alpha", "both"), beta = connector("Beta", "push");
	const ui = await open(t, { canHost: false, peers: [alpha, beta] });
	const toggle = (name: string) => [...ui.host.querySelectorAll("label")]
		.find(label => label.textContent?.includes(name))?.querySelector("input");
	const automatic = () => toggle("Automatically accept sessions");
	const existing = () => toggle("Also link matching local copies");
	assert.ok(automatic() && !automatic()!.checked && !existing());
	alpha.autoAccept = "new";
	await ui.check(automatic());
	assert.ok(automatic()?.checked && existing() && !existing()!.checked);
	assert.match(ui.host.textContent!, /may sync back to this peer/);
	alpha.autoAccept = "all";
	await ui.check(existing());
	await ui.click("Beta");
	assert.ok(!automatic() && !existing());
	await ui.click("Alpha");
	assert.ok(existing()?.checked);
	alpha.autoAccept = "off";
	await ui.check(automatic());
	assert.ok(!automatic()?.checked && !existing());
	assert.deepEqual(ui.posts, ["new", "all", "off"].map(autoAccept => ({ op: "autoAccept", peerId: alpha.id, autoAccept })));
});

it("requires renewed consent for an existing copy, renders an untrusted title as text and can decline instead", async t => {
	const peer = connector("Alpha", "pull");
	const offer: SyncShareStatus = { offerId: "incoming", chatId: "c", title: '<img id="foreign-title" src="bad">', source: "host", state: "offered", present: false };
	peer.shares = [offer];
	const ui = await open(t, { canHost: false, peers: [peer] });
	assert.ok(ui.host.textContent!.includes(offer.title) && !ui.host.querySelector("#foreign-title"));
	assert.ok(ui.find("Pull") && !ui.find("Push") && !ui.find("Sync both ways") && !ui.find("Offer selected"));
	assert.ok(!ui.input(search) && !ui.find("Withdraw"));
	ui.next.post = Response.json({ code: "selection_stale", error: "The local copy changed." }, { status: 409 });
	offer.present = true;
	await ui.click("Accept");
	assert.deepEqual(ui.posts, [{ op: "accept", peerId: peer.id, offerId: offer.offerId, present: false }]);
	assert.match(ui.messages("alert"), /The local copy changed/);
	await ui.click("Refresh");
	assert.ok(ui.button("Accept").disabled && !ui.button("Decline").disabled);
	assert.match(ui.host.textContent!, /existing|already/i);
	await ui.check(ui.host.querySelector<HTMLInputElement>('li input[type="checkbox"]'));
	offer.state = "accepted";
	await ui.click("Accept");
	assert.deepEqual(ui.posts.at(-1), { op: "accept", peerId: peer.id, offerId: offer.offerId, present: true });
	assert.ok(ui.find("Stop sharing") && !ui.find("Accept") && !ui.find("Decline"));
	peer.shares = [{ ...offer, offerId: "another", state: "offered" }];
	await ui.click("Refresh");
	assert.ok(ui.button("Accept").disabled, "acknowledgement must not carry to another invitation");
	peer.shares = [];
	await ui.click("Decline");
	assert.deepEqual(ui.posts.at(-1), { op: "stop", peerId: peer.id, offerId: "another" });
});

it("connects with a masked token, bounds automatic and manual sync by the grant, and reports conflicts", async t => {
	const status: SyncStatus = { canHost: false, peers: [] };
	const ui = await open(t, status);
	assert.ok(!ui.find("Create token") && !ui.select("Grant direction"));
	assert.equal(ui.input("Sync token")?.type, "password");
	const peer = connector("Beta", "push");
	await ui.type("Link name", peer.name);
	await ui.type("HTTPS origin", peer.origin!);
	await ui.type("Sync token", pairingToken);
	status.peers = [peer];
	await ui.click("Connect");
	assert.deepEqual(ui.posts, [{ op: "connect", name: peer.name, origin: peer.origin, token: true }]);
	assert.ok(!ui.host.innerHTML.includes(pairingToken));
	assert.ok(!ui.find("Pull") && !ui.find("Sync both ways") && !ui.find("Revoke token"));
	assert.deepEqual([...ui.select("Automatic sync")!.querySelectorAll("option")].map(option => option.value).sort(), ["off", "push"]);
	peer.automatic = "off";
	await ui.choose("Automatic sync", "off");
	assert.deepEqual(ui.posts.at(-1), { op: "automatic", peerId: peer.id, automatic: "off" });
	const run = Promise.withResolvers<Response>();
	ui.next.post = run.promise;
	await ui.click("Push");
	assert.deepEqual(ui.posts.at(-1), { op: "run", peerId: peer.id, direction: "push" });
	const push = ui.find("Push");
	assert.ok(!push || push.disabled || push.closest("fieldset[disabled]"));
	peer.lastRunAt = "2026-10-01T12:00:00Z";
	peer.lastResult = { pushed: 7, pulled: 0, unchanged: 0, failed: 0, conflicts: 1 };
	peer.shares = [{ offerId: "diverged", chatId: "a", title: "Linear algebra", source: "connector", state: "conflict", present: true }];
	await act(async () => run.resolve(Response.json({ ...status, result: peer.lastResult })));
	assert.match(ui.messages("status"), /7/);
	assert.match(ui.host.textContent!, /Sync stopped — resolve using Learning data export\/import, then share again/);
	assert.ok(!ui.find("Stop sharing") && !ui.find("Accept"));
	status.peers = [];
	await ui.click("Disconnect");
	assert.deepEqual(ui.posts.at(-1), { op: "remove", peerId: peer.id });
	assert.ok(!ui.find("Push"));
});

it("shows a newly issued host token only until dismissal and revokes the selected grant", async t => {
	const old: SyncPeerStatus = { id: "old", name: "Tablet", role: "host", allow: "push", autoOffer: false, autoAccept: "off", shares: [], running: false };
	const status: SyncStatus = { canHost: true, peers: [old] };
	const ui = await open(t, status);
	assert.ok(!ui.find("Offer selected") && !ui.input("New sync token"));
	const grants = ui.select("Grant direction")!;
	assert.equal(grants.querySelector('option[value="push"]')?.textContent, "Receive");
	assert.equal(grants.querySelector('option[value="pull"]')?.textContent, "Send");
	const grant: SyncPeerStatus = { ...old, id: "new", name: "Laptop", allow: "both" };
	await ui.type("Link name", grant.name);
	status.peers.push(grant);
	ui.next.post = Response.json({ ...status, token: pairingToken });
	await ui.click("Create token");
	assert.deepEqual(ui.posts, [{ op: "issue", name: grant.name, allow: "both" }]);
	assert.equal(ui.button(grant.name).getAttribute("aria-pressed"), "true");
	const token = ui.input("New sync token");
	assert.ok(token?.hasAttribute("readonly") && token.value === pairingToken);
	await ui.click("Dismiss token");
	assert.ok(!ui.input("New sync token") && !ui.host.innerHTML.includes(pairingToken));
	await ui.click("Refresh");
	assert.ok(!ui.input("New sync token") && !ui.find("Dismiss token"));
	assert.ok(ui.find("Offer selected") && !ui.select("Automatic sync"));
	assert.ok(!ui.find("Push") && !ui.find("Pull") && !ui.find("Sync both ways") && !ui.find("Disconnect"));
	status.peers = [old];
	await ui.click("Revoke token");
	assert.deepEqual(ui.posts.at(-1), { op: "remove", peerId: grant.id });
	assert.ok(!ui.find(grant.name) && !ui.host.innerHTML.includes(pairingToken));
});
