import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {stage,text} from '../src/store/learning-archives/records.ts';
import {strictJson} from '../src/store/learning-archives/json.ts';
import {snapshot} from '../src/server/learning-archives/manifest.ts';
import {readArchive,writeArchive} from '../src/server/learning-archives/codec.ts';

test('deterministic ZIP32, lossless UTF-8 and strict directory binding',async t=>{
	const dir=await mkdtemp(join(tmpdir(),'lh-codec-'));
	t.after(()=>rm(dir,{recursive:true,force:true}));
	const snap=snapshot('workspace',randomUUID(),[await stage(dir,'prompt','system-prompt.md','\ufeff exact\r\n'),await stage(dir,'nodes','','')]);
	const file=join(dir,'test.zip');
	await writeArchive(snap,file,t.signal);
	await writeArchive(snap,file+'2',t.signal);
	const bytes=await readFile(file);
	assert.deepEqual(bytes,await readFile(file+'2'));
	const imported=await readArchive(file,dir,t.signal);
	assert.deepEqual(imported.manifest,snap.manifest);
	assert.equal(await text(imported.records[1]!), '\ufeff exact\r\n');
	const central=bytes.readUInt32LE(bytes.length-6);
	for(const at of [6,14,18,22,30,48,central+8,central+41,central+42,central+46]) {
		// Flip the Unix file type to symlink, not an irrelevant permission bit.
		const corrupt=Buffer.from(bytes);corrupt[at]=corrupt[at]!^(at===central+41?0x20:1);
		await writeFile(file,corrupt);await assert.rejects(readArchive(file,dir,t.signal));
	}
	await writeFile(file,Buffer.concat([bytes,Buffer.alloc(1)]));await assert.rejects(readArchive(file,dir,t.signal));
	assert.throws(()=>snapshot('workspace',randomUUID(),[...snap.records,...snap.records]));
});
test('unsafe keys, aliases, unsafe numbers and deep nesting refused',()=>{
	for(const data of ['{"a":1,"\\u0061":2}','{"__proto__":1}','{"constructor":{}}','1e999','9007199254740992','['.repeat(65)+']'.repeat(65)]) assert.throws(()=>strictJson(data));
});
