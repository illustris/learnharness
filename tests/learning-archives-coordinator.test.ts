import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runAs} from '../src/core/user-context.ts';
import {assertWorkspaceWrite,claimWorkspaceUse,waitForArchiveCut,withArchiveCut,withWorkspaceUse} from '../src/core/workspace-use.ts';

process.env.LH_OIDC_ISSUER='https://example.invalid';
const a={sub:'A'},b={sub:'B'};
test('nested use counts to settlement, cuts admit other owners only, stale detached callbacks cannot publish',async()=>{
	const {promise,resolve}=Promise.withResolvers<void>();
	let release!:()=>void;
	const stale=Promise.withResolvers<void>();
	let detached!:Promise<void>;
	await runAs(a,()=>withWorkspaceUse(()=>{
		release=claimWorkspaceUse();
		detached=stale.promise.then(()=>assertWorkspaceWrite());
	}));
	await assert.rejects(runAs(a,()=>withArchiveCut(async()=>{})),{status:409});
	release();release();
	const cut=runAs(a,()=>withArchiveCut(async()=>{await promise;assertWorkspaceWrite();}));
	await assert.rejects(runAs(a,()=>withWorkspaceUse(()=>{})),{status:423});
	let read=false;
	const pending=runAs(a,async()=>{await waitForArchiveCut();read=true;});
	await runAs(b,()=>withWorkspaceUse(()=>assertWorkspaceWrite()));
	assert.equal(read,false);resolve();await cut;await pending;assert.equal(read,true);
	stale.resolve();await assert.rejects(detached,{status:423});
});
