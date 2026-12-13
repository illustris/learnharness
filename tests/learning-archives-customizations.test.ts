import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {seedCustomizations} from './learning-archive-fixture.ts';
import {text,stage} from '../src/store/learning-archives/records.ts';

const dir=await mkdtemp(join(tmpdir(),'learning-customizations-'));
process.env.LH_DATA_DIR=dir;
process.env.LH_AUTH_FILE=join(dir,'auth.json');
await writeFile(process.env.LH_AUTH_FILE,'{}');
delete process.env.LH_OIDC_ISSUER;
// Isolate config before evaluating adapters.
const {captureInventory}=await import('../src/store/learning-archives/inventory.ts');
const {exportCustomizations,planCustomizations}=await import('../src/server/learning-archives/customizations.ts');
test('only portable deltas and exact saved Markdown cross workspaces',async t=>{
	t.after(()=>rm(dir,{recursive:true,force:true}));
	const {state,markdown}=await seedCustomizations(dir);
	const warnings:string[]=[];
	const incoming=await exportCustomizations((await captureInventory(dir)).records,dir,warnings);
	const data=await Promise.all(incoming.map(text));
	assert.doesNotMatch(data.join(''),/SECRET_|workerRequestConcurrency/);
	const local=[await stage(dir,'settings','',JSON.stringify({version:1,agent:{workerRequestConcurrency:2,fileAccess:{restricted:true,folders:[]}}}))];
	const plan=await planCustomizations({incoming,local,dir,warnings,mode:'restore',enablePrompts:false,nodes:new Map(),sources:new Map(),receipt:{}});
	const saved=new Map(await Promise.all(plan.changes.map(async r=>[r.kind,await text(r)] as const)));
	assert.equal(saved.get('flashcard-source'),markdown);
	assert.deepEqual(JSON.parse(saved.get('flashcards')!).propositions,state.propositions);
	assert.equal(saved.get('prompt'),'');
	const settings=JSON.parse(saved.get('settings')!);
	assert.equal(settings.agent.fileAccess.restricted,true);
	assert.equal(settings.agent.workerRequestConcurrency,2);
	assert.equal(settings.agent.tools.explain,false);
	assert.equal(settings.appearance.theme,'archive-green');
});
