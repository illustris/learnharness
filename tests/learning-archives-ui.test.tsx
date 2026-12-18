import React, { act, useState } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { it } from "node:test";
import { parseHTML } from "linkedom";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { ArchiveReview } from "../components/settings/archive-review.tsx";
import { LearningDataSection } from "../components/settings/learning-data-section.tsx";
import type { ImportOptions, ImportReview } from "../src/core/index.ts";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { dropdownMenu } from "./helpers/dropdown.ts";
import { installModalDom } from "./modal-dom.ts";

const review: ImportReview = {
	previewId: "preview", mode: "merge", canRestore: false, canApply: true,
	counts: {}, dependencies: [], omissions: [], warnings: [], auditor: "fixture:auditor",
	sessions: [
		{ id: "a", title: "Local edits", status: "diverged", reasons: ["Both titles changed"], action: "skip", choices: ["skip", "fork"] },
		{ id: "b", title: "Continued", status: "fast-forward", reasons: ["Compatible additions"], action: "advance", choices: ["skip", "advance"], held: true },
		{ id: "c", title: "Branches", status: "fast-forward", reasons: ["Choose a branch"], action: "skip", choices: ["skip"], targets: ["first", "second"] },
	],
	nodes: [
		{ id: "alias", name: "Alias", statement: "One", targetId: "alias", suggestions: ["existing"] },
		{ id: "linked", name: "Mapped", statement: "Original", targetId: "existing", suggestions: [] },
		...Array.from({ length: 11 }, (_, i) => ({ id: `new${i}`, name: `Incoming ${i}`, statement: "A unit", targetId: `fresh${i}`, suggestions: [] })),
	],
	destinations: [{ id: "existing", name: "Unit", statement: "One" }],
	prompts: [{ id: "teach/intro", text: "<script>untrusted()</script>", enabled: true }, { id: "teach/help", text: "", enabled: false }],
};

it("offers a sensitive archive review, not an immediate download or import", () => {
	const { document } = parseHTML(renderToStaticMarkup(<LearningDataSection />));
	const section = document.querySelector('[data-testid="learning-data"]')!;
	assert.match(section.textContent!, /unencrypted/i);
	assert.match(section.textContent!, /secrets/);
	assert.match(section.textContent!, /unsent drafts/);
	assert.match(section.textContent!, /Whole workspace/);
	assert.match(section.textContent!, /Sessions/);
	assert.match(section.textContent!, /Review export/);
	assert.match(section.textContent!, /Import archive/);
	assert.doesNotMatch(section.textContent!, /Download archive|Apply import|Extract uncovered/);
	assert.equal(section.querySelector('input[type="file"]')?.getAttribute("accept"), ".lharchive");
});

it("shows conflicts, pauses, branch choices and text overrides without opting into any of them", () => {
	const { document } = parseHTML(renderToStaticMarkup(<ArchiveReview review={review} options={{}} change={() => assert.fail()} disabled={false} uploadId="u" onBusy={() => assert.fail()} />));
	const text = document.toString();
	assert.equal(document.querySelector('button[aria-label="Import mode"] span:not([aria-hidden])')?.textContent, "Merge");
	assert.match(text, /Skip \(2\)/);
	assert.match(text, /Advance \(1\)/);
	assert.match(text, /Both titles changed/);
	assert.match(text, /Paused until/);
	assert.equal(document.querySelector('button[aria-label="Action for Local edits"] span:not([aria-hidden])')?.textContent, "Skip");
	assert.ok(document.querySelector('option[value="first"]'));
	assert.ok(document.querySelector('option[value="second"]'));
	assert.equal(document.querySelector('option[value="first"][selected], option[value="second"][selected]'), null);
	assert.equal(document.querySelector("script"), null);
	assert.equal(document.querySelector("pre")?.textContent, review.prompts[0]!.text);
	assert.match(text, /teach\/help/);
	assert.match(text, /Enable imported prompt overrides/);
	assert.equal(document.querySelector('input[type="checkbox"]')?.hasAttribute("checked"), false);
	assert.match(text, /Matching statement: Unit/);
	assert.ok(document.querySelector('select[aria-label="Link Alias to destination"] option[value=""][selected]'));
	assert.match(text, /fixture:auditor/);
	assert.match(text, /11 unresolved nodes in 2 batches/);
	assert.match(text, /may incur charges/);
	assert.match(text, /matched aliases/);
});

it("prevents partial restore and never offers paid suggestions for restore, omit or fully resolved nodes", () => {
	const restore: ImportReview = { ...review, mode: "restore", canRestore: true, sessions: [
		{ id: "a", title: "New", status: "new", reasons: [], action: "create", choices: ["skip", "create"] },
	], destinations: [] };
	const cases: [ImportReview, ImportOptions][] = [[restore, {}], [review, { graph: "omit" }], [{ ...review, nodes: review.nodes.slice(0, 2) }, {}]];
	for (const [preview, options] of cases) {
		const html = renderToStaticMarkup(<ArchiveReview review={preview} options={options} disabled={false} uploadId="u" onBusy={() => assert.fail()} change={() => assert.fail()} />);
		assert.doesNotMatch(html, /Suggest paraphrases/);
		if (preview.mode === "restore") {
			const { document } = parseHTML(html);
			assert.equal(document.querySelector('button[aria-label="Import mode"] span:not([aria-hidden])')?.textContent, "Restore");
			assert.equal(document.querySelector('[aria-label="Action for New"]'), null);
			assert.equal(document.querySelector('[role="radio"]:not([disabled])'), null);
		}
		if (options.graph === "omit") assert.doesNotMatch(html, /Enable imported prompt overrides|Link Alias/);
	}
});

it("requests only on consent, cancels even while locked, resumes at the interrupted page and requires manual acceptance", async () => {
	const dom = parseHTML('<html><body><div id="root"></div></body></html>');
	const { window, document } = dom;
	const keys = ["window", "document", "HTMLElement", "Element", "fetch", "IS_REACT_ACT_ENVIRONMENT"];
	const saved = keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
	const calls: { url: string; method?: string; body: unknown }[] = [];
	const changes: ImportOptions[] = [];
	const busy: boolean[] = [];
	const first = Promise.withResolvers<Response>();
	let active: AbortSignal | undefined;
	const fetch = async (url: string, init: RequestInit) => {
		calls.push({ url, method: init.method, body: JSON.parse(String(init.body)) });
		if (calls.length === 1) return first.promise;
		if (calls.length === 2) {
			active = init.signal!;
			const { promise, reject } = Promise.withResolvers<Response>();
			active.addEventListener("abort", () => reject(new Error("cancelled")));
			return promise;
		}
		if (calls.length === 3) return Response.json({ error: "Auditor unavailable" }, { status: 503 });
		return Response.json({ links: [], usage: { inputTokens: 20, outputTokens: 5 }, model: review.auditor, hasMore: false });
	};
	Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Element: window.Element, fetch, IS_REACT_ACT_ENVIRONMENT: true });
	const restoreDom = installModalDom(dom);
	const host = document.getElementById("root")!;
	const root = createRoot(host);
	function Harness({ preview }: { preview: ImportReview }) {
		const [disabled, setDisabled] = useState(false);
		const [options, setOptions] = useState<ImportOptions>({});
		return <InteractionLayersProvider><ArchiveReview review={preview} options={options} disabled={disabled} uploadId="u" change={next => { changes.push(next); setOptions(next); }} onBusy={value => { busy.push(value); setDisabled(value); }} /></InteractionLayersProvider>;
	}
	async function click(label: string) {
		const control = [...host.querySelectorAll("button")].find(button => button.textContent === label);
		assert.ok(control, label);
		assert.equal(control.disabled, false);
		await act(async () => control.click());
	}
	async function select(label: string, value: string) {
		const control = host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
		assert.ok(control.querySelector(`option[value="${value}"]`));
		await act(async () => {
			for (const option of control.querySelectorAll("option")) option.toggleAttribute("selected", option.value === value);
			control.dispatchEvent(new window.Event("change", { bubbles: true }));
		});
	}
	try {
		await act(async () => root.render(<Harness preview={review} />));
		const mode = host.querySelector<HTMLButtonElement>('button[aria-label="Import mode"]')!;
		await act(async () => mode.click());
		assert.ok(dropdownMenu(mode).querySelector('[value="restore"][disabled]'));
		await act(async () => mode.click());
		assert.equal(calls.length, 0);
		await click("Suggest paraphrases");
		const request = { url: "/api/learning-archives/uploads/u/suggest", method: "POST" };
		assert.deepEqual(calls, [{ ...request, body: { previewId: "preview", page: 0 } }]);
		assert.equal(host.querySelector("select")?.hasAttribute("disabled"), true);
		await act(async () => first.resolve(Response.json({ links: [{ id: "new0", linkTo: "existing" }], model: review.auditor, usage: { inputTokens: 12, outputTokens: 2 }, hasMore: true })));
		assert.deepEqual(calls[1], { ...request, body: { previewId: "preview", page: 1 } });
		await click("Cancel suggestions");
		assert.equal(active?.aborted, true);
		assert.deepEqual(busy, [true, false]);
		assert.match(host.textContent!, /Suggestions cancelled/);
		await click("Resume suggestions");
		assert.match(host.querySelector('[role="alert"]')!.textContent!, /Auditor unavailable/);
		assert.equal(host.querySelector('select[aria-label="Link Alias to destination"]')?.hasAttribute("disabled"), false);
		await click("Resume suggestions");
		assert.deepEqual(calls.slice(2), [calls[1], calls[1]]);
		assert.deepEqual(busy, [true, false, true, false, true, false]);
		assert.match(host.textContent!, /32 input, 7 output/);
		assert.match(host.textContent!, /Suggested paraphrase:/);
		assert.deepEqual(changes, []);
		await select("Link Incoming 0 to destination", "existing");
		const action = host.querySelector<HTMLButtonElement>('button[aria-label="Action for Local edits"]')!;
		await act(async () => action.click());
		const choices = dropdownMenu(action).querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]');
		assert.deepEqual([...choices].map(option => option.getAttribute("value")), ["skip", "fork"]);
		assert.equal(choices[0]!.getAttribute("aria-checked"), "true");
		await act(async () => choices[1]!.click());
		assert.deepEqual(changes.at(-1), { links: [{ id: "new0", linkTo: "existing" }], sessionActions: { a: { action: "fork" } } });
		await act(async () => root.render(<Harness preview={{ ...review, previewId: "fresh" }} />));
		assert.doesNotMatch(host.textContent!, /Suggested paraphrase:|32 input/);
		await click("Omit");
		assert.deepEqual(changes.at(-1), { mode: "merge", graph: "omit", sessionActions: { a: { action: "fork" } } });
		assert.equal(calls.length, 4);
	} finally {
		await act(async () => root.unmount());
		restoreDom();
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	}
});
