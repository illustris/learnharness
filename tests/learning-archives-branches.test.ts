import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {ChatRecord} from '../src/core/contracts/chat.ts';
import {stage} from '../src/store/learning-archives/records.ts';
import {receiptBook} from '../src/server/learning-archives/receipts.ts';

const dir=await mkdtemp(join(tmpdir(),'lh-branches-'));
process.env.LH_DATA_DIR=dir;
process.env.LH_AUTH_FILE=join(dir,'auth.json');
await writeFile(process.env.LH_AUTH_FILE,'{}');
delete process.env.LH_OIDC_ISSUER;
// Configuration is captured on first import.
const {bundleIndex}=await import('../src/store/learning-archives/bundles.ts');
const {reserveSessions,classify,acceptSession}=await import('../src/server/learning-archives/sessions.ts');
const at='2026-01-01T00:00:00Z';
const chat=(history:string):ChatRecord=>({id:'chat_a',version:2,createdAt:at,updatedAt:at,title:'Lesson',messages:Array.from(history,(content,i)=>({role:'user',id:'msg_'+i,content,timestamp:1+i}))});
async function record(c:ChatRecord) {return stage(dir,'chat',c.id,JSON.stringify(c));}
test('explicit fork is remembered by branch and deletion never silently recreates',async t=>{
	t.after(()=>rm(dir,{recursive:true,force:true}));
	const warnings:string[]=[],{origin}=receiptBook(undefined,randomUUID());
	const original=await record(chat('ABD'));
	const plan={local:await bundleIndex([original],true,warnings),incoming:await bundleIndex([await record(chat('ABC'))],false,warnings),
		receipt:origin,options:{},reserved:new Set<string>(),warnings,portable:structuredClone};
	async function decide() {
		const route=(await reserveSessions(plan)).get('chat_a')!;
		const decision=await classify(plan,route,(bundle,fork)=>({...bundle,chat:{...bundle.chat,id:fork?route.fork!:route.target}}));
		acceptSession(origin,route,decision);return decision;
	}
	assert.equal((await decide()).row.status,'diverged');
	plan.options={sessionActions:{chat_a:{action:'fork'}}};
	const fork=(await decide()).result!.chat;
	assert.notEqual(fork.id,'chat_a');
	plan.local=await bundleIndex([original,await record(fork)],true,warnings);plan.options={};
	assert.equal((await decide()).row.status,'identical');
	plan.incoming=await bundleIndex([await record(chat('ABCE'))],false,warnings);
	const next=await decide();assert.equal(next.result!.chat.id,fork.id);assert.equal(next.row.action,'advance');
	plan.local=await bundleIndex([original],true,warnings);
	const deleted=(await decide()).row;assert.equal(deleted.action,'skip');assert.match(deleted.reasons.join(' '),/deleted/);
});
