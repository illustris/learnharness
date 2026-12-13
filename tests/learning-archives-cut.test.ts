import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,rm,writeFile,mkdir} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {runAs} from '../src/core/user-context.ts';
import {withArchiveCut} from '../src/core/workspace-use.ts';
import {seedCustomizations} from './learning-archive-fixture.ts';

const base=await mkdtemp(join(tmpdir(),'lh-cut-'));
process.env.LH_DATA_DIR=base;
process.env.LH_AUTH_FILE=join(base,'auth.json');
await writeFile(process.env.LH_AUTH_FILE,'{}');
process.env.LH_OIDC_ISSUER='https://issuer.invalid';
process.env.LH_OIDC_CLIENT_ID='test';
// The request wrapper and journal capture the configured root on import.
const {ensureRecovered}=await import('../src/server/learning-archives/recovery.ts');
const {withUser,setRequestUserForTests}=await import('../src/server/request-user.ts');
const {captureWorkspace,commitPlan}=await import('../src/server/learning-archives/workspace.ts');
const {planImport}=await import('../src/server/learning-archives/planner.ts');
const {historyPolicy}=await import('../src/server/learning-archives/history.ts');
const {prepareExport}=await import('../src/server/learning-archives/export.ts');
const {archiveDir,ensureDirectory,owner}=await import('../src/store/learning-archives/paths.ts');
const {privatePath}=await import('../src/store/learning-archives/records.ts');
const a={sub:'A'},b={sub:'B'};
test.after(()=>rm(base,{recursive:true,force:true}));
test('ordinary writes get 423 during a cut, reads wait, other owner stays usable',async()=>{
	await runAs(a,ensureRecovered);await runAs(b,ensureRecovered);
	const lock=Promise.withResolvers<void>();
	const exclusive=runAs(a,()=>withArchiveCut(()=>lock.promise));
	const route=withUser(()=>Response.json({owner:owner()}));
	try {
		setRequestUserForTests(a);
		assert.equal((await route(new Request('http://localhost',{method:'POST'}))).status,423);
		const read=route(new Request('http://localhost'));
		setRequestUserForTests(b);
		assert.deepEqual(await (await route(new Request('http://localhost'))).json(),{owner:'user:B'});
		lock.resolve();await exclusive;
		assert.deepEqual(await (await read).json(),{owner:'user:A'});
	} finally {lock.resolve();setRequestUserForTests(undefined);}
});
test('destination graph append after preview invalidates all preallocated changes',async()=>{
	const source=await runAs(a,async()=>{
		await seedCustomizations(join(base,'users','A'));
		const dir=await ensureDirectory(privatePath(archiveDir(),'source'));
		return prepareExport(await captureWorkspace(dir),{scope:'workspace'},dir,historyPolicy.portable);
	});
	await runAs(b,async()=>{
		const dir=await ensureDirectory(privatePath(archiveDir(),'dest'));
		const preview=await planImport(source.snapshot,await captureWorkspace(dir),{},dir,historyPolicy);
		assert.equal(preview.review.mode,'restore');
		const graph=join(base,'users','B','graph');await mkdir(graph,{recursive:true});
		await writeFile(join(graph,'nodes.jsonl'),'\n');
		await assert.rejects(commitPlan({...preview,owner:owner(),uploadId:randomUUID(),optionsHash:'choices',archiveHash:'digest'},dir,'digest','choices'),{status:409,code:'preview_stale'});
		assert.deepEqual((await captureWorkspace(dir)).records.map(r=>r.kind),['nodes']);
	});
});
