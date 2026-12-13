import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mapCoverage} from '../src/server/learning-archives/coverage.ts';
import {coverageSlots} from '../src/core/coverage.ts';
import type {ChatRecord} from '../src/core/contracts/chat.ts';

test('mapped coverage follows unchanged teacher prose only',()=>{
	const lesson=(id:string,text:string):ChatRecord=>({id,title:'Test',createdAt:'2026-01-01',updatedAt:'2026-01-01',messages:[{
		role:'assistant',content:[{type:'text',text}],id:`msg_${id}`,timestamp:1,model:'test',provider:'test',api:'openai-completions',stopReason:'stop',
		usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
	}]});
	const source=lesson('a','Hello'),fork=lesson('b','Hello');
	const row={chatId:'a',fp:coverageSlots(source.messages)[0]!.fp,tokens:10,foldedAt:source.createdAt};
	const next=coverageSlots(fork.messages)[0]!;
	assert.deepEqual(mapCoverage([row],source,fork),[{...row,chatId:'b',tokens:next.tokens,fp:next.fp}]);
	assert.deepEqual(mapCoverage([row],source,lesson('b','changed')),[]);
	assert.deepEqual(mapCoverage([{...row,fp:'unknown'}],source,fork),[]);
});
