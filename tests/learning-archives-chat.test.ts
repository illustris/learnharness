import type * as ChatValidation from "../src/store/learning-archives/chat.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

const root = mkdtempSync(join(tmpdir(), "lh-native-archive-"));
process.env.LH_DATA_DIR = root;
process.env.LH_AUTH_FILE = join(root, "auth.json");
writeFileSync(process.env.LH_AUTH_FILE, "{}");
after(() => rmSync(root, {recursive:true, force:true}));
// Install the temporary workspace before loading any application dependencies.
const validation = await import("../src/store/learning-archives/chat.ts");
const validateChat: typeof ChatValidation.validateChat = validation.validateChat;
const { pathReferenceCount } = validation;
const { strictJson } = await import("../src/store/learning-archives/json.ts");
const { ArchiveError, digest } = await import("../src/store/learning-archives/records.ts");
const at = "2026-01-01T00:00:00.000Z";
const chat = { id:"chat_a", title:"Lesson", createdAt:at, updatedAt:at, messages:[] };
const usage = {input:1, output:1, cacheRead:0, cacheWrite:0, totalTokens:2, cost:{input:0, output:0, cacheRead:0, cacheWrite:0, total:0}};
const assistant = {id:"a", timestamp:0, role:"assistant", provider:"p", model:"m", api:"a", usage, stopReason:"toolUse", content:[{type:"text", text:"Prose", textSignature:"sig"}]};
const result = {id:"r", timestamp:1, role:"toolResult", toolCallId:"c", toolName:"old", content:[], isError:false};
const call = {id:"c", type:"toolCall", name:"old", arguments:{legacy:true}};
const marker = {id:"m", timestamp:2, role:"custom", display:true, content:""};
function invalid(value:unknown) {
	assert.throws(() => validateChat(value, chat.id, []), e => e instanceof ArchiveError && e.status === 422);
}

for (const id of ["chat_mv27rrra_feff23b6", "chat_mv293wv5_10656952"]) {
	test(`preserves native golden history and accounting: ${id}`, () => {
		const source = readFileSync(new URL(`./fixtures/golden-data/chats/${id}.json`, import.meta.url), "utf8");
		const record = strictJson(source);
		const warnings:string[] = [];
		validateChat(record, id, warnings);
		assert.deepEqual(record, JSON.parse(source));
		assert.deepEqual(warnings, []);
	});
}

test("portable records exclude local authority, runtime state and corrupt native blocks", () => {
	const local = {...chat, version:3, archive:{ importedMessageIds:[], importedJobIds:[] }};
	validateChat(local, chat.id, [], true);
	for (const bad of [local, {...local, version:2}, {...chat, version:4}, {...chat, id:"chat_b"}, {...chat, system:"run"}, {...chat, tools:[]}, {...chat, createdAt:"yesterday"}]) invalid(bad);
	for (const messages of [[assistant, assistant], [result], [{...assistant, role:"system"}], [{...assistant, content:[{type:"text", text:1}]}], [{...assistant, content:[{...call, arguments:[]}]}], [{...assistant, usage:{...usage, output:-1}}], [{...marker, customType:"new-marker", details:{}}], [{...marker, customType:"compaction", details:{firstKeptMessageId:"gone", at, tokensBefore:10}}]]) invalid({...chat, messages});
});

test("plan version is preserved; edges and retained snapshots must independently form DAGs", () => {
	const nodes = [{id:"a", title:"One"}, {id:"b", title:"Two"}];
	const edge = {from:"a", to:"b"};
	const tree = {nodes, version:45, edges:[edge]};
	const record = {...chat, tree};
	validateChat(record, chat.id, []);
	assert.equal(record.tree.version, 45);
	for (const edges of [[edge, edge], [edge, {from:"b", to:"a"}], [{from:"a", to:"missing"}]]) invalid({...chat, tree:{...tree, edges}});
	const pose = {...assistant, content:[{...call, name:"plan_init"}]};
	const block = {kind:"full", at, current:null, nodes:nodes.map(n => ({...n, status:"upcoming"})), edges:[edge, edge]};
	invalid({...record, messages:[pose, {...marker, customType:"plan-block", details:{planCallId:"c", block}}]});
});

test("side reply usage and partial delivery refer to actual assistant prose", () => {
	const reply = {role:"assistant", id:"side_r", text:"Answer", at};
	const anchor = {messageId:"a", partId:"a-t0", blockIndex:0, blockText:"Prose"};
	const thread = {anchor, id:"side_a", createdAt:at, open:true, messages:[reply], contextSnapshot:[reply]};
	const details = {threadId:thread.id, updates:[{...reply, text:"An", append:false, pending:true}]};
	const delivery = {...marker, customType:"side-question", display:false, details};
	const turn = {id:"turn", messageId:reply.id, at, model:"p:m", steps:[{inputTokens:4}]};
	const record = {...chat, messages:[assistant, delivery], sideChats:[thread], turns:[turn]};
	validateChat(record, chat.id, []);
	assert.equal(reply.text, "Answer");
	invalid({...record, sideChats:[{...thread, anchor:{...anchor, partId:"a-t1"}}]});
	invalid({...record, turns:[turn, turn]});
	invalid({...record, messages:[assistant, {...delivery, details:{...details, updates:[{...reply, append:1}]}}]});
});

test("image byte identity and metadata are independent of original paths", () => {
	const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
	const snapshotId = digest(Buffer.from(data, "base64"));
	const snapshot = {mimeType:"image/png", width:1, height:1, data};
	const image = {type:"image", mimeType:snapshot.mimeType, data};
	const user = {role:"user", id:"u", timestamp:0, content:[image, {type:"text", text:"See `/not/a/file`"}]};
	const pose = {...assistant, content:[{...call, name:"show_image"}]};
	const details = {snapshotId, path:"/absent/image.png", width:1, height:1, mimeType:snapshot.mimeType};
	const messages = [user, pose, {...result, toolName:"show_image", details}];
	const record:unknown = {...chat, messages, imageSnapshots:{[snapshotId]:snapshot}};
	const warnings:string[] = [];
	validateChat(record, chat.id, warnings);
	assert.equal(pathReferenceCount(record), 2);
	assert.deepEqual(warnings, []);
	validateChat({...chat, messages}, chat.id, warnings);
	assert.match(warnings.join(""), /missing/i);
	invalid({...chat, imageSnapshots:{["0".repeat(64)]:snapshot}});
	invalid({...chat, imageSnapshots:{[snapshotId]:{...snapshot, width:2}}});
	for (const bad of [{...image, data:data + "="}, {...image, mimeType:"image/jpeg"}, {...image, data:"YWJj"}]) invalid({...chat, messages:[{...user, content:[bad]}]});
});

test("question answers bind to a physical occurrence even with recycled IDs and inert schemas", () => {
	const occurrence = {messageId:"a", contentIndex:0, toolCallId:"c", toolName:"old"};
	const identity = {pluginId:"test", typeId:"code", contractVersion:1};
	const schema = {$ref:"https://example.invalid/schema"};
	const q = {...identity, protocolVersion:1, occurrence, questionId:"q", label:"Question", variant:"probe", input:{question:"?", payload:null}, questionSchema:schema, answerSchema:schema, showThinking:false, requiresAnswerRefinement:false};
	const pose = {...assistant, content:[call], lhQuestions:{0:q}};
	const details = {...identity, kind:"plugin-question", questionId:"q", answeredAt:at, answer:null};
	const answer = {...result, lhQuestionOccurrence:occurrence, details};
	const prefix = [{...assistant, id:"earlier", content:[call]}, {...result, id:"first"}, pose];
	const record = {...chat, messages:[...prefix, answer]};
	validateChat(record, chat.id, []);
	assert.equal(q.answerSchema.$ref, "https://example.invalid/schema");
	invalid({...chat, messages:[...prefix, {...answer, lhQuestionOccurrence:{...occurrence, messageId:"earlier"}}]});
	invalid({...chat, messages:[...prefix, {...answer, details:{...details, questionId:"other"}}]});
	invalid({...chat, messages:[{...pose, lhQuestions:{1:q}}]});
	invalid({...chat, messages:[...prefix, answer, {...answer, id:"repeat"}]});
});

test("plugin practice submissions cannot change the saved contract or precede the pose", () => {
	const identity = {pluginId:"test", typeId:"code", contractVersion:1, problemId:"p"};
	const pluginProblem = {...identity, protocolVersion:1, label:"Problem", problemSchema:{}, submissionSchema:{}, requiresSubmissionRefinement:false, requiresProcessing:true, input:{statement:"?", mode:"recall", modelSolution:"!", payload:null}};
	const prefix = [{...assistant, content:[call]}, {...result, details:{pluginProblem}}];
	const details = {...identity, kind:"plugin-problem-submission", submission:1, thinking:"", processing:{result:null}, submittedAt:at};
	const submitted = {...marker, customType:details.kind, details};
	const record = {...chat, kind:"practice", messages:[...prefix, submitted]};
	validateChat(record, chat.id, []);
	assert.deepEqual(details.processing, {result:null});
	invalid({...record, messages:[submitted, ...prefix]});
	invalid({...record, messages:[...prefix, {...submitted, details:{...details, contractVersion:2}}]});
});
