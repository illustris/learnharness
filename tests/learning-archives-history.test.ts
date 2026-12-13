import assert from 'node:assert/strict';
import {test} from 'node:test';
import {historyPolicy,portableBundle} from '../src/server/learning-archives/history.ts';
import {validProvenance} from '../src/store/learning-archives/provenance.ts';
import type {SessionBundle} from '../src/core/learning-archives.ts';
import {pendingPluginQuestionOf} from '../src/core/native-messages.ts';

const at='2026-01-01T00:00:00Z';
const pose:SessionBundle={jobs:[],chat:{id:'chat_test',title:'Example',version:2,createdAt:at,updatedAt:at,messages:[{
	id:'pose',role:'assistant',api:'openai-completions',provider:'test',model:'test',stopReason:'toolUse',timestamp:1,
	usage:{input:0,output:0,totalTokens:0,cacheRead:0,cacheWrite:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
	content:[{type:'toolCall',name:'old_plugin_name',id:'call',arguments:{}}],
	lhQuestions:{'0':{protocolVersion:1,pluginId:'fixture',typeId:'code',label:'Code',variant:'probe',questionId:'question-pose',contractVersion:1,
		occurrence:{messageId:'pose',contentIndex:0,toolCallId:'call',toolName:'old_plugin_name'},input:{question:'Example?',payload:{}},
		questionSchema:{$ref:'https://invalid.invalid/schema'},answerSchema:{type:'string',pattern:'['},showThinking:true,requiresAnswerRefinement:false}},
}]}};
test('remote and invalid schemas are retained only as inert local provenance',()=>{
	const {bundle,held}=historyPolicy.install(pose);
	assert.equal(held,false);assert.equal(bundle.chat.version,3);
	assert.deepEqual(bundle.chat.archive?.importedMessageIds,['pose']);
	assert.equal(bundle.chat.archive?.savedSchemas?.length,2);
	assert.equal(pendingPluginQuestionOf(bundle.chat.messages)?.questionId,'question-pose');
	assert.doesNotMatch(JSON.stringify(bundle.chat.messages),/invalid.invalid|pattern/);
	assert.deepEqual(portableBundle(bundle),pose);
	assert.equal(validProvenance({...bundle.chat,archive:{...bundle.chat.archive!,savedSchemas:[]}}),false);
});
