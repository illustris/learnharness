import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runAs} from '../src/core/user-context.ts';

const dir=await mkdtemp(join(tmpdir(),'learning-models-'));
process.env.LH_DATA_DIR=dir;
process.env.LH_AUTH_FILE=join(dir,'auth.json');
await writeFile(process.env.LH_AUTH_FILE,'{}');
process.env.LH_OIDC_ISSUER='http://localhost:7501';
process.env.LH_OIDC_CLIENT_ID='test';
process.env.LH_DEFAULT_QUIZZING='free';
// Only evaluate config and the catalog after setting isolated paths.
const {admitPin,admitSlots,modelPolicyHash}=await import('../src/server/learning-archives/models.ts');
const {effectiveSettings}=await import('../src/server/stores.ts');
test('locked and shared-only operator catalogs: never introduce personal pins, no discovery',async t=>{
	t.after(()=>rm(dir,{recursive:true,force:true}));
	let calls=0;
	t.mock.method(globalThis,'fetch',()=>{calls++;throw Error('No discovery');});
	const previous={model:{provider:'existing',id:'old'}},incoming={model:{provider:'personal',id:'new'}};
	const warnings:string[]=[],slot={endpoint:'shared',id:'cached'};
	const policies=new Set<string>();
	for(const allowUserModels of [false,'shared-only']) {
		await writeFile(join(dir,'operator-models.json'),JSON.stringify({version:1,allowUserModels,
			endpoints:[{id:'shared',label:'Class',type:'openai-compatible',baseUrl:'http://localhost:7502',apiKeyEnv:'CLASS_KEY',models:[{id:'cached'}]}],
			slots:{strong:slot,cheap:slot,vision:slot}}));
		runAs({sub:'A'},()=>{
			policies.add(modelPolicyHash());
			assert.equal(admitPin(incoming,warnings),undefined);
			assert.equal(admitPin(incoming,warnings,previous),previous);
			assert.deepEqual(admitSlots({cheap:incoming},warnings,{cheap:previous}),{cheap:previous});
			assert.equal(effectiveSettings().agent.tools.explain,true);
		});
	}
	assert.equal(policies.size,2);assert.equal(calls,0);assert.ok(warnings.length);
});
