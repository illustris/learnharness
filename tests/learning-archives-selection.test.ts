import assert from 'node:assert/strict';
import {mkdtemp,rm,mkdir,writeFile} from 'node:fs/promises';
import {test} from 'node:test';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const dir=await mkdtemp(join(tmpdir(),'lh-selection-'));
process.env.LH_DATA_DIR=dir;
process.env.LH_AUTH_FILE=join(dir,'auth.json');
await writeFile(process.env.LH_AUTH_FILE,'{}');
delete process.env.LH_OIDC_ISSUER;
// Config captures paths at module evaluation, after isolation above.
const {captureSelection,selection}=await import('../src/server/learning-archives/selection.ts');

test('session inventory omits other learners, job payloads, credentials, prompts and unrelated records',async t=>{
	t.after(()=>rm(dir,{recursive:true,force:true}));
	for(const folder of ['jobs','chats','prompts']) await mkdir(join(dir,folder));
	for(const id of ['a','b']) {
		await writeFile(join(dir,'chats',id+'.json'),JSON.stringify({id}));
		await writeFile(join(dir,'jobs',id+'.json'),JSON.stringify({chatId:id}));
	}
	await writeFile(join(dir,'settings.json'),'{}');
	await writeFile(join(dir,'prompts','system-prompt.md'),'excluded');
	const selected=await captureSelection(dir,selection({scope:'sessions',chatIds:['a']}));
	assert.deepEqual(selected.records.map(r=>[r.kind,r.id]),[['chat','a'],['job','a']]);
	for(const chatIds of [[],['a','a'],['b/../a'],['x']]) await assert.rejects(async()=>captureSelection(dir,selection({scope:'sessions',chatIds})),{status:400});
	const changed=await captureSelection(dir,selection({scope:'workspace'}));
	assert.deepEqual(changed.records.map(r=>r.kind),['settings','chat','chat','job','job','prompt']);
	await writeFile(join(dir,'settings.json'),'{ }');
	assert.notEqual((await captureSelection(dir,{scope:'workspace'})).hash,changed.hash);
});
