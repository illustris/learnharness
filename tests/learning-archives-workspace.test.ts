import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runAs} from '../src/core/user-context.ts';

const base=await fs.mkdtemp(join(tmpdir(),'learning-workspace-'));
process.env.LH_DATA_DIR=base;
process.env.LH_AUTH_FILE=join(base,'auth.json');
await fs.writeFile(process.env.LH_AUTH_FILE,'{}');
process.env.LH_OIDC_ISSUER='https://issuer.invalid';
// Config captures LH_DATA_DIR on first evaluation; isolate it before importing stores.
const {captureInventory}=await import('../src/store/learning-archives/inventory.ts');
const {resolveSourcePath}=await import('../src/agent/tools/fs-shared.ts');
const {ensureDirectory,archiveDir}=await import('../src/store/learning-archives/paths.ts');

test('hosted inventory fails closed before reads; private paths stay inaccessible through aliases',async t=>{
	t.after(()=>fs.rm(base,{force:true,recursive:true}));
	await assert.rejects(captureInventory(base),/No user scope/);
	await runAs({sub:'A'},async()=>{
		const dir=await ensureDirectory(archiveDir()),home=join(base,'users','A');
		await fs.symlink(dir,join(home,'alias'));
		assert.throws(()=>resolveSourcePath(join(home,'alias','receipts.json')),/protected/);
		assert.equal(resolveSourcePath(join(home,'notes')),join(home,'notes'));
		const chats=join(home,'chats');
		await fs.symlink(dir,chats);
		await assert.rejects(captureInventory(dir),/Unsafe/);
		await fs.unlink(chats);await fs.mkdir(chats);
		await fs.link(process.env.LH_AUTH_FILE!,join(chats,'a.json'));
		await assert.rejects(captureInventory(dir),/Unsafe/);
		await fs.writeFile(join(chats,'A.json'),'{}');
		await assert.rejects(captureInventory(dir),/collision/);
	});
	await runAs({sub:'B'},async()=>assert.deepEqual((await captureInventory(base)).records,[]));
});
