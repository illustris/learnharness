import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:https';
import type {AddressInfo,LookupFunction} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after,test} from 'node:test';
import {fetch as send} from 'undici';

const root=mkdtempSync(join(tmpdir(),'lh-sync-clock-'));
process.env.LH_DATA_DIR=root;
process.env.LH_AUTH_FILE=join(root,'auth.json');
writeFileSync(process.env.LH_AUTH_FILE,'{}');
delete process.env.LH_OIDC_ISSUER;
delete process.env.LH_DESKTOP_SERVER;
delete process.env.LH_DESKTOP_API_SECRET;
// Server configuration captures the data root on import.
const {safeFetchOverride,createAddressCheckedAgent,isPublicAddress}=await import('../src/agent/tools/safe-fetch.ts');
const {connect,initializeSessionSync,runPeerSync}=await import('../src/server/session-sync/runner.ts');
const {peers,update,remove}=await import('../src/server/session-sync/state.ts');
const {POST}=await import('../app/api/session-sync/peers/route.ts');
const {chatStore}=await import('../src/store/chats.ts');
const token=()=>'lhs1_'+randomBytes(32).toString('base64url');
const signal=new AbortController().signal;
after(()=>{delete safeFetchOverride.current;rmSync(root,{recursive:true,force:true});});

test('only an address-checked public HTTPS origin may see the grant; no redirect, credentials, rebound or untrusted certificate',async()=>{
	let sent=0;
	safeFetchOverride.current=async()=>{sent++;throw Error('unexpected dispatch');};
	for(const origin of ['http://research.invalid','https://127.0.0.1','https://[::1]','https://localhost.',
		'https://a.localhost','https://192.168.1.5','https://user:secret@research.invalid','https://research.invalid/#',
		'https://research.invalid?query','https://research.invalid/path','https://research.invalid/../','https://[::ffff:7f00:1]']) {
		await assert.rejects(connect('Denied',origin,token()));
	}
	assert.equal(sent,0);
	const cert=readFileSync(new URL('./fixtures/security-tls/cert.pem',import.meta.url));
	const key=readFileSync(new URL('./fixtures/security-tls/key.pem',import.meta.url));
	const paths:string[]=[];
	const server=createServer({cert,key},(req,res)=>{
		paths.push(req.url!);res.writeHead(307,{location:'/redirected',connection:'close'});res.end();
	});
	server.listen(0,'127.0.0.1');await once(server,'listening');
	const origin='https://research.invalid:'+(server.address() as AddressInfo).port;
	const lookup:LookupFunction=(_,options,done)=>options.all?done(null,[{address:'127.0.0.1',family:4}]):done(null,'127.0.0.1',4);
	try {
		for(const dispatcher of [createAddressCheckedAgent(isPublicAddress,{ca:cert,lookup}),
			createAddressCheckedAgent(()=>true,{lookup}),createAddressCheckedAgent(()=>true,{ca:cert,lookup})]) {
			safeFetchOverride.current=async(url,init)=>send(url,{...init as object,dispatcher}) as unknown as Promise<Response>;
			try {await assert.rejects(connect('Denied',origin,token()),{code:'peer_unavailable'});}
			finally {await dispatcher.close();}
		}
		assert.deepEqual(paths,['/api/session-sync']);assert.deepEqual(await peers(),[]);
	} finally {server.closeAllConnections();server.close();await once(server,'close');}
});

test('invalid or partial replies cannot save links, repin origins, or change consent',async()=>{
	const origin='https://host.invalid',credential=token();
	const valid={v:1,op:'exchange',originId:randomUUID(),offers:[],accepted:[],closed:[],acks:[],allow:'pull'};
	for(const reply of [()=>Response.json({...valid,unknown:true}),()=>Response.json({...valid,accepted:[randomUUID()]}),
		()=>Response.json({...valid,allow:'off'}),()=>new Response(JSON.stringify(valid)),
		()=>new Response(JSON.stringify(valid).slice(0,-1),{headers:{'content-type':'application/json'}}),
		()=>new Response(JSON.stringify(valid)+' '.repeat(4*1024*1024),{headers:{'content-type':'application/json'}})]) {
		safeFetchOverride.current=async()=>reply();
		await assert.rejects(connect('Host',origin,credential));
		assert.equal((await peers()).length,0);
	}
	safeFetchOverride.current=async()=>Response.json(valid);
	await connect('Host',origin,credential);
	const peer=(await peers())[0]!;
	await assert.rejects(connect('Another',origin,credential),{code:'selection_stale'});
	safeFetchOverride.current=async()=>Response.json({...valid,originId:randomUUID(),offers:[{
		offerId:randomUUID(),chatId:'a',identity:'0'.repeat(64),title:'Wrong workspace',
	}]});
	await assert.rejects(runPeerSync(peer.id,'pull',signal),{code:'origin_mismatch'});
	const now=(await peers())[0];assert.ok(now?.role==='connector');
	assert.equal(now.remoteOriginId,valid.originId);assert.equal(now.automatic,'off');assert.deepEqual(now.shares,[]);
	await remove(peer.id);
});

test('one five-minute runner survives an offline peer, skips overlap and observes Off without disabling manual sync',async t=>{
	const alpha='https://alpha.invalid',beta='https://beta.invalid';
	const ids=new Map([[alpha,randomUUID()],[beta,randomUUID()]]);
	const calls:string[]=[];
	const offers=new Map<string,string[]>();
	let offline=false,denied=false;
	const started=Promise.withResolvers<void>(),released=Promise.withResolvers<void>();
	let pause=false;
	safeFetchOverride.current=async(url,init)=>{
		const target=new URL(url);calls.push(target.origin);
		const body=JSON.parse(String(init.body));
		offers.set(target.origin,body.offers.map((row:{chatId:string})=>row.chatId));
		assert.equal(target.pathname,'/api/session-sync');assert.equal(target.search,'');
		assert.equal(init.redirect,'error');assert.equal(init.cache,'no-store');assert.equal(init.credentials,'omit');
		const headers=new Headers(init.headers);assert.ok(headers.has('authorization')&&!headers.has('cookie'));
		if(offline&&target.origin===alpha)throw Error('private network failure');
		if(denied)return new Response(null,{status:401});
		if(pause) {started.resolve();await released.promise;}
		return Response.json({v:1,op:'exchange',originId:ids.get(target.origin),offers:[],accepted:[],closed:[],acks:[],allow:'both'});
	};
	await connect('Alpha',alpha,token());await connect('Beta',beta,token());
	const [first,second]=await peers();assert.ok(first&&second);
	const existing=chatStore.createChat('Existing');
	const enabled=await POST(new Request('http://localhost/api/session-sync/peers',{method:'POST',headers:{'content-type':'application/json'},
		body:JSON.stringify({op:'autoOffer',peerId:second.id,enabled:true})}));
	assert.equal(enabled.status,200);
	assert.equal((await enabled.json()).peers[1].shares[0].chatId,existing.id);
	calls.length=0;offline=true;
	t.mock.timers.enable({apis:['setInterval']});
	// Retain the real timer callback's promise so assertions wait for disk I/O, not a sleep.
	const schedule=globalThis.setInterval;
	let done=Promise.resolve();
	const intervals=t.mock.method(globalThis,'setInterval',(fn:()=>Promise<void>,delay:number)=>schedule(()=>{done=fn();},delay));
	await Promise.all([initializeSessionSync(),initializeSessionSync()]);
	assert.equal(intervals.mock.callCount(),1);
	const later=chatStore.createChat('After startup');
	t.mock.timers.tick(299_999);assert.deepEqual(calls,[]);
	t.mock.timers.tick(1);await done;assert.deepEqual(calls,[alpha,beta]);
	assert.deepEqual(offers.get(alpha),[]);
	assert.deepEqual(offers.get(beta),[existing.id,later.id]);
	const state=await peers();assert.equal(state[0]?.lastError,'peer_unavailable');assert.equal(state[1]?.lastResult?.failed,0);
	offline=false;pause=true;
	const manual=runPeerSync(second.id,'pull',signal);await started.promise;
	await assert.rejects(runPeerSync(first.id,'push',signal),{code:'sync_busy'});
	t.mock.timers.tick(300_000);await done;assert.deepEqual(calls,[alpha,beta,beta]);
	pause=false;released.resolve();await manual;
	await update(list=>{for(const p of list)if(p.role==='connector')p.automatic='off';});
	t.mock.timers.tick(300_000);await done;assert.equal(calls.length,3);
	await runPeerSync(first.id,'both',signal);assert.equal(calls.length,4);
	denied=true;
	await update(list=>{for(const p of list)if(p.role==='connector')p.automatic='pull';});
	const response=await POST(new Request('http://localhost/api/session-sync/peers',{method:'POST',headers:{'content-type':'application/json'},
		body:JSON.stringify({op:'run',peerId:first.id,direction:'pull'})}));
	assert.equal(response.status,502);assert.equal((await response.json()).code,'peer_unauthorized');
	const failed=(await peers())[0];assert.ok(failed?.role==='connector');assert.equal(failed.automatic,'off');
	await remove(first.id);await remove(second.id);
});
