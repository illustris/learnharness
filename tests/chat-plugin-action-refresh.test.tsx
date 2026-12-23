import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { Chat } from "../components/chat.tsx";
import { KeyboardShortcuts } from "../components/keyboard-shortcuts.tsx";
import { useNotifyHub } from "../components/server-events.tsx";
import { useInteractionLayers, type InteractionLayersController } from "../components/interaction-layers.tsx";
import type { LhMessage } from "../src/core/native-messages.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

// Exercise Chat -> DockOverlay -> QuestionDock, not a test-authored notification bridge.
for (const thinking of [false, true]) for (const overflow of [false, true]) test(`production Chat isolates ${thinking ? "thinking" : "answer"} edits with fresh ${overflow ? "overflow" : "inline"} and shortcut actions`, async () => {
  let ownerRenders = 0, controller!: InteractionLayersController;
  let syncLesson!: () => void;
  let canonical: Promise<string> | undefined;
  const writes: string[] = [];
  // Count the actual component function without replacing its hooks or children.
  const TrackedChat = new Proxy(Chat, { apply(target, self, args) { ownerRenders++; return Reflect.apply(target, self, args); } });
  const messages: LhMessage[] = [{
    id: "question", role: "assistant", api: "openai-completions", provider: "fixture", model: "fixture", timestamp: 1,
    stopReason: "toolUse", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    content: [{ type: "text", text: "Unchanged synthetic lesson." }, { type: "toolCall", id: "pending", name: thinking ? "quiz" : "explain", arguments: thinking
      ? { type: "predict", question: "Choose the result", options: [{ label: "One", value: "one" }, { label: "Two", value: "two" }], correctAnswer: "one", explanation: "Fixture" }
      : { question: "Explain the result", correctAnswer: "Fixture" } }],
  }];
  function Session() {
    controller = useInteractionLayers();
    const hub = useNotifyHub()!;
    syncLesson = () => hub.dispatch("workspace-imported", JSON.stringify({ sections: [], sync: true }));
    return <><KeyboardShortcuts /><TrackedChat chatId="one" title="Synthetic lesson" initialMessages={messages} /></>;
  }
  const savedObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
  // Fixed geometry: draft edits must not simulate legitimate dock-height updates.
  Object.assign(globalThis, { ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } });
  const captured: { placement: string; text: string }[] = [];
  let fixture: Awaited<ReturnType<typeof mountPluginChrome>> | undefined;
  try {
    fixture = await mountPluginChrome({ activate(ctx) {
      ctx.registerAction({ id: "draft", name: "Read draft", shortcut: { scope: { sessions: ["teaching"] }, defaultBinding: "mod+shift+d" }, disabled(context) {
        if (context.surface !== "session" || context.view.input.type !== "answer") return true;
        return !(thinking ? context.view.input.draft.thinking : context.view.input.draft.text).trim();
      }, run(context) {
        if (context.surface === "session" && context.view.input.type === "answer") captured.push({ placement: context.placement, text: thinking ? context.view.input.draft.thinking : context.view.input.draft.text });
      } });
      ctx.placeAction({ id: "draft", actionId: "draft", location: "top-bar", sessions: ["teaching"] });
    } }, <Session />, {
      strictMode: true, pathname: "/chat/one", prepareDom(dom) {
        const prototype = dom.window.HTMLElement.prototype;
        const saved = [
          [dom.window, "location"], [dom.window, "localStorage"], [prototype, "getAnimations"], [prototype, "offsetWidth"],
        ].map(([object, key]) => ({ object: object as object, key: key as string, descriptor: Object.getOwnPropertyDescriptor(object, key as string) }));
        const values = new Map<string, string>();
        Object.defineProperty(dom.window, "location", { configurable: true, value: new URL("http://fixture/chat/one") });
        Object.defineProperty(dom.window, "localStorage", { configurable: true, value: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) } });
        Object.defineProperty(prototype, "getAnimations", { configurable: true, value: () => [] });
        Object.defineProperty(prototype, "offsetWidth", { configurable: true, get() { return this.clientWidth; } });
        return () => { for (const { object, key, descriptor } of saved) { if (descriptor) Object.defineProperty(object, key, descriptor); else Reflect.deleteProperty(object, key); } };
      }, fetch: async (input, init) => {
        const url = String(input);
        if (init?.method && init.method !== "GET") writes.push(url);
        if (url === "/api/models") return Response.json({ providers: [], models: [], slots: {} });
        if (url === "/api/settings") return Response.json({});
        if (url === "/api/chats/one") return Response.json({ id: "one", title: await canonical, messages, turnInFlight: false });
        if (url === "/api/chats/one/side-chats") return Response.json({ threads: [] });
        if (url === "/api/jobs?chatId=one") return Response.json({ jobs: [], turnInFlight: false });
        assert.fail(`Unexpected fixture request: ${url}`);
      },
    });
    const mounted = fixture;
    const editor = () => mounted.document.querySelector<HTMLElement>(`[data-testid="${thinking ? "thinking" : "answer"}-field"] [data-file-path-input]`)!;
    assert.ok(editor(), "production dock must expose the real field");
    await mounted.resize(overflow ? 120 : 2400);
    if (overflow) await mounted.click(mounted.document.querySelector<HTMLElement>('[aria-label="More plugin actions"]')!);
    const button = () => mounted.document.querySelector<HTMLButtonElement>('[data-plugin-action="fixture/draft"]')!;
    assert.equal(button().closest('[role="menu"]') !== null, overflow);
    assert.equal(button().disabled, true);
    const baseline = ownerRenders;
    const type = async (value: string) => { await act(async () => { editor().textContent = value; editor().dispatchEvent(new window.Event("input", { bubbles: true })); }); };
    for (let i = 1; i <= 12; i++) await type("a".repeat(i));
    assert.equal(button().disabled, false);
    await type(""); assert.equal(button().disabled, true);
    await type("latest draft"); assert.equal(button().disabled, false);
    assert.equal(ownerRenders, baseline, "draft notification must not invalidate production Chat");
    await mounted.click(button());
    await type("shortcut draft");

    // A saved rename lands while the learner is still answering the same question.
    const field = editor();
    const title = () => mounted.document.querySelector("[data-plugin-chrome-title]")!.textContent;
    assert.equal(title(), "Synthetic lesson");
    const saved = Promise.withResolvers<string>();
    canonical = saved.promise;
    await act(async () => syncLesson());
    assert.equal(editor(), field, "the pending canonical read must not unmount the editor");
    await act(async () => {
      saved.resolve("Synced lesson");
      // Let the canonical GET and response body finish inside this act scope.
      await setImmediate();
    });
    canonical = undefined;
    assert.equal(title(), "Synced lesson");
    assert.equal(editor(), field);
    assert.equal(field.textContent, "shortcut draft");
    assert.deepEqual(writes, [], "refresh must not submit the draft or start inference");
    const key = new window.Event("keydown", { bubbles: true, cancelable: true });
    Object.assign(key, { key: "d", code: "KeyD", metaKey: true, shiftKey: true });
    await act(async () => { controller.captureKeyDown(key as KeyboardEvent); mounted.document.body.dispatchEvent(key); });
    assert.equal(key.defaultPrevented, true);
    assert.deepEqual(captured, [{ placement: "top-bar", text: "latest draft" }, { placement: "keyboard", text: "shortcut draft" }]);
    await mounted.render(null);
    assert.equal(mounted.owner.manager.shortcutPageContext(), undefined, "departed Chat must release its shortcut reader");
    await mounted.render(<Session />);
    assert.equal(editor().textContent, "", "re-entry must not retain the departed form's draft");
    const context = mounted.owner.manager.shortcutPageContext();
    assert.equal(context?.surface, "session");
    if (context?.surface === "session") { assert.equal(context.view.input.type, "answer"); if (context.view.input.type === "answer") assert.equal(thinking ? context.view.input.draft.thinking : context.view.input.draft.text, ""); }
  } finally {
    await fixture?.close();
    if (savedObserver) Object.defineProperty(globalThis, "ResizeObserver", savedObserver); else Reflect.deleteProperty(globalThis, "ResizeObserver");
  }
});
