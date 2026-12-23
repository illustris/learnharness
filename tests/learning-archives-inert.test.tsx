import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";
import { ImportedPartContext } from "../components/imported-part-context.tsx";
import { MessageResponse } from "../components/ai-elements/message.tsx";
import { SubagentSteerCard } from "../components/artifacts/steer-card.tsx";
import { DemoOutputCard } from "../components/artifacts/demo-card.tsx";
import { PluginQuestionPart } from "../components/plugin-question-part.tsx";
import { PluginQuestionDockContent } from "../components/plugin-question-dock.tsx";
import { PluginProblemDockContent } from "../components/plugin-problem-dock.tsx";
import { PluginProblemSubmitted } from "../components/plugin-problem-submitted.tsx";
import { ToolPartRenderer } from "../components/plugin-renderers.tsx";
import { SideThreadBody } from "../components/side-thread.tsx";
import { buildSubagentSteer, projectView, type LhMessage, type PluginFrontendModule,
	type PluginQuestionSnapshot, type PluginProblemSnapshot, type PluginQuestionRenderer, type PluginProblemRenderer } from "../src/core/index.ts";
import { newCompactionMarker } from "../src/core/compaction.ts";

(globalThis as Record<string, unknown>).React = React;
const at = "2026-11-01T00:00:00Z";
const fence = "```lesson\narchived source\n```";
const occurrence = { messageId: "pose", contentIndex: 0, toolName: "custom_tool", toolCallId: "call" };
const identity = { pluginId: "fixture", typeId: "code", contractVersion: 1 };
const question: PluginQuestionSnapshot = {
	...identity, occurrence, protocolVersion: 1, variant: "probe", label: "Code question", questionId: "q",
	input: { question: `Public question\n\n${fence}`, payload: { reference: "PRIVATE" } },
	questionSchema: {}, answerSchema: {}, showThinking: false, requiresAnswerRefinement: false,
};
const problem: PluginProblemSnapshot = {
	...identity, protocolVersion: 1, label: "Code problem", problemId: "p",
	input: { statement: `Public problem\n\n${fence}`, payload: { reference: "PRIVATE" }, mode: "composition", modelSolution: fence },
	problemSchema: {}, submissionSchema: {}, requiresSubmissionRefinement: false, requiresProcessing: false,
};
const submission = { ...identity, kind: "plugin-problem-submission", problemId: problem.problemId, submission: "Saved submission", submittedAt: at, thinking: "" };
const pose: LhMessage = { ...fauxAssistantMessage([fauxToolCall("custom_tool", {}, { id: "call" })], { stopReason: "toolUse" }), id: "pose" };
const ack: LhMessage = { id: "ack", role: "toolResult", toolName: "custom_tool", toolCallId: "call", isError: false, content: [], timestamp: 2 };
const answer: LhMessage = { ...ack, lhQuestionOccurrence: occurrence, details: {
	...identity, kind: "plugin-question", questionId: question.questionId, answer: "Saved answer", answeredAt: at,
} };
const posed: LhMessage = { ...pose, lhQuestions: { "0": question } };

test("physical message origin survives grouping, provider prose, folded results and marker splices", () => {
	const plan: LhMessage = { ...fauxAssistantMessage([fauxToolCall("plan_init", {}, { id: "plan" })]), id: "plan-owner" };
	const archived: LhMessage = { ...fauxAssistantMessage([
		fauxThinking("Thought"), fauxToolCall("send_to_user", { message: fence }, { id: "send" }),
	]), id: "history" };
	const summary = newCompactionMarker("Summary", { firstKeptMessageId: plan.id, tokensBefore: 100, at });
	const messages: LhMessage[] = [
		{ id: "user", role: "user", timestamp: 0, content: "Question" }, plan,
		{ ...ack, id: "plan-result", toolName: "plan_init", toolCallId: "plan", details: { ok: true } },
		{ id: "block", role: "custom", display: true, content: "", timestamp: 1, customType: "plan-block", details: { block: {} } },
		archived, { ...fauxAssistantMessage("Local prose"), id: "local" }, summary,
	];
	const parts = projectView(messages, undefined, new Set(["history", "block", "user", summary.id])).flatMap(m => m.parts);
	assert.deepEqual(parts.filter(p => p.imported).map(p => p.type), ["text", "data-compaction-cut", "data-plan-block", "step-start", "reasoning", "text", "data-compaction"]);
	assert.equal(parts.find(p => p.text === fence)?.imported, true);
	assert.equal(parts.find(p => p.text === "Local prose")?.imported, undefined);
	assert.ok(projectView(messages).every(m => m.parts.every(p => !("imported" in p))));
	const second: LhMessage = { ...pose, id: "later" };
	const paired = projectView([posed, second, answer], undefined, new Set([answer.id]))[0]!.parts.filter(p => p.toolCallId);
	assert.deepEqual(paired.map(p => [p.state, !!p.imported]), [["output-available", true], ["input-available", false]]);
});

test("a local conclusion never activates the code fence of an imported practice acknowledgement", () => {
	const end = { ...fauxAssistantMessage([fauxToolCall("conclude", { outcome: "solved" }, { id: "end" })]), id: "end-owner" };
	const messages = [pose, { ...ack, details: JSON.parse(JSON.stringify({ pluginProblem: problem })) }, end];
	for (const id of [pose.id, ack.id]) {
		const calls = projectView(messages, undefined, new Set([id]))[0]!.parts.filter(p => p.toolCallId);
		assert.equal(calls[0]?.pluginProblem?.problemId, "p");
		assert.equal(calls[1]?.reveal, fence);
		assert.deepEqual(calls.map(p => p.imported), [true, true]);
	}
});

function renderers() {
	const seen: string[] = [];
	const mount = (kind: string) => () => { seen.push(kind); };
	const editor = (kind: string) => () => {
		seen.push(kind);
		return { focus() {}, update() {}, dispose() {} };
	};
	const q: PluginQuestionRenderer = { id: "code", supportedContractVersions: [1], mountQuestion: mount("question"), mountAnswered: mount("answer"), mountAnswerEditor: editor("answer editor") };
	const p: PluginProblemRenderer = { id: "code", supportedContractVersions: [1], mountSubmitted: mount("submission"), mountSubmissionEditor: editor("submission editor") };
	const frontend: PluginFrontendModule = { activate(ctx) {
		ctx.registerQuestionRenderer(q);
		ctx.registerProblemRenderer(p);
		ctx.registerToolRenderer({ toolName: "custom_tool", mount: mount("tool"), backgroundPresentation: "plain" });
		ctx.registerCodeBlock({ language: "lesson", mount: mount("code") });
	} };
	return { seen, frontend, q, p };
}

test("installed renderers cannot consume imported tools, worker deliveries, questions, submissions or nested fences", async () => {
	const { frontend, seen } = renderers();
	const worker = buildSubagentSteer({ id: "job", kind: "plugin", toolCallId: "call" }, {
		pluginId: "fixture", toolName: "custom_tool", text: `Saved brief\n\n${fence}`, input: {}, outcome: { id: "task", status: "succeeded", result: "worker details" },
	});
	const render = (imported: boolean) => {
		const ids = imported ? new Set([worker.id, answer.id]) : undefined;
		const answered = projectView([posed, answer], undefined, ids)[0]!.parts.find(p => p.pluginQuestion)!;
		return <>
			<ToolPartRenderer part={{ imported, type: "tool-custom_tool", state: "output-available", output: "Saved result" }} />
			<SubagentSteerCard message={projectView([worker], undefined, ids)[0]!} />
			<PluginQuestionPart chatId="chat" part={answered} />
			<ImportedPartContext.Provider value={imported}>
				<MessageResponse>{fence}</MessageResponse>
				<PluginProblemSubmitted chatId="chat" data={submission} snapshot={problem} />
			</ImportedPartContext.Provider>
		</>;
	};
	const ui = await mountPluginChrome(frontend, render(true), {
		prepareDom({ window }) {
			// Linkedom has no geometry observer for the scrollable tool payloads.
			const restore: (() => void)[] = [];
			function supply(target: object, key: string, value: unknown) {
				const previous = Object.getOwnPropertyDescriptor(target, key);
				Object.defineProperty(target, key, { configurable: true, value });
				restore.push(() => {
					if (previous) Object.defineProperty(target, key, previous);
					else Reflect.deleteProperty(target, key);
				});
			}
			supply(globalThis, "ResizeObserver", class { observe() {} disconnect() {} });
			supply(window.HTMLElement.prototype, "clientHeight", 100);
			supply(window.HTMLElement.prototype, "scrollHeight", 100);
			return () => restore.forEach(fn => fn());
		},
	});
	try {
		const text = ui.document.body.textContent!;
		for (const expected of ["Saved result", "Saved brief", "Public question", "Saved answer", "Saved submission", "archived source"]) assert.ok(text.includes(expected), expected);
		assert.doesNotMatch(text, /PRIVATE/);
		assert.deepEqual(seen, []);
		await ui.render(render(false));
		assert.deepEqual(seen.sort(), ["answer", "code", "submission", "tool", "tool"]);
		await ui.render(render(true));
		assert.equal(ui.document.querySelector("[data-plugin-renderer]"), null);
		assert.match(ui.document.body.textContent!, /Saved submission/);
	} finally { await ui.close(); }
});

test("an imported dock ignores even explicit compatible editor registrations and offers dismissal", async () => {
	const { frontend, seen, q, p } = renderers();
	const shared = { ready: true, expanded: true, available: true, chatId: "chat", reconciliation: "ready" as const, onExpand() {}, send: async () => false };
	const ui = await mountPluginChrome(frontend, <ImportedPartContext.Provider value={true}>
		<PluginQuestionDockContent {...shared} snapshot={question} registration={{ pluginId: "fixture", renderer: q }}
			reveal={false} readingRef={{ current: null }} draft={{ answer: { status: "empty" }, thinking: "", readingThinking: "" }} onMicAvailable={() => {}} dismiss={async () => {}} />
		<PluginProblemDockContent {...shared} snapshot={problem} occurrence={occurrence} registration={{ pluginId: "fixture", renderer: p }}
			draft={{ submission: { status: "empty" }, thinking: "" }} />
	</ImportedPartContext.Provider>, { fetch: async () => Response.json({ settings: { version: 1 } }) });
	try {
		assert.deepEqual(seen, []);
		assert.match(ui.document.body.textContent!, /Public question.*Dismiss question.*Public problem.*Problem unavailable/s);
		assert.doesNotMatch(ui.document.body.textContent!, /PRIVATE/);
		assert.ok(ui.document.querySelector('button[type="submit"]')?.hasAttribute("disabled"));
		assert.ok(ui.document.querySelector('[data-testid="practice-send"]')?.hasAttribute("disabled"));
	} finally { await ui.close(); }
});

test("side responses are inert before the main refresh and held sessions have no side ask or retry", async () => {
	const { frontend, seen } = renderers();
	const ui = await mountPluginChrome(frontend, <SideThreadBody readOnly importedMessageIds={new Set(["old"])}
		onAsk={async () => false} onClose={() => {}} onExpand={() => {}} onFloat={() => {}} onStop={() => {}}
		state={{ mode: "panel", threadId: "thread", segmentId: "source", anchor: { kind: "composer" }, answering: false, streamText: "", messages: [
			{ id: "old", role: "assistant", at, text: fence }, { id: "new", role: "assistant", at, text: fence, imported: true, error: "Interrupted" },
		] }} />);
	try {
		assert.deepEqual(seen, []);
		assert.match(ui.document.body.textContent!, /archived source.*archived source/s);
		assert.doesNotMatch(ui.document.body.textContent!, /Retry answer/);
		assert.equal(ui.document.querySelector("textarea"), null);
	} finally { await ui.close(); }
});

test("only an explicit click opens the corresponding imported demo in an opaque sandbox", async () => {
	const demo = { title: "Pendulum", html: "<script>const example = 1;</script>", tested: true as const };
	const message = buildSubagentSteer({ id: "job", kind: "demo", toolCallId: "demo" }, demo);
	const card = <SubagentSteerCard message={projectView([message], undefined, new Set([message.id]))[0]!} />;
	assert.doesNotMatch(renderToStaticMarkup(card), /<iframe|const example/);
	const native = renderToStaticMarkup(<DemoOutputCard output={demo} />);
	assert.match(native, /data-testid="demo-preview"/);
	assert.doesNotMatch(native, /<iframe|const example/);
	const ui = await mountPluginChrome({ activate() {} }, card);
	try {
		assert.equal(ui.document.querySelector("iframe"), null);
		const button = Array.from(ui.document.querySelectorAll("button")).find(el => el.textContent === "Open imported demo");
		assert.ok(button);
		await ui.click(button);
		assert.equal(ui.document.querySelector("iframe")?.getAttribute("sandbox"), "allow-scripts");
		assert.equal(ui.document.querySelector('[data-testid="demo-download"]'), null);
		const changed = buildSubagentSteer({ id: "job", kind: "demo", toolCallId: "demo" }, { ...demo, html: "different" });
		await ui.render(<SubagentSteerCard message={projectView([changed], undefined, new Set([changed.id]))[0]!} />);
		assert.equal(ui.document.querySelector("iframe"), null);
	} finally { await ui.close(); }
});

test("imported SVG is an image document; diagram fences stay literal", () => {
	const figure = buildSubagentSteer({ id: "figure", kind: "visual", toolCallId: "figure" }, { svg: '<svg xmlns="http://www.w3.org/2000/svg"><script>example()</script></svg>' });
	const html = renderToStaticMarkup(<SubagentSteerCard message={projectView([figure], undefined, new Set([figure.id]))[0]!} />);
	assert.match(html, /<img[^>]*data:image\/svg\+xml/);
	assert.doesNotMatch(html, /<script|visual-download|<iframe|<object/);
	const diagram = renderToStaticMarkup(<ImportedPartContext.Provider value={true}><MessageResponse>{"```mermaid\ngraph LR; A-->B\n```"}</MessageResponse></ImportedPartContext.Provider>);
	assert.match(diagram, /graph LR/);
	assert.doesNotMatch(diagram, /md-mermaid|<svg/);
});
