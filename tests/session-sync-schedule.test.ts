import assert from 'node:assert/strict';
import {AsyncLocalStorage} from 'node:async_hooks';
import {randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:https';
import type {AddressInfo,LookupFunction} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after,test} from 'node:test';
import {setImmediate as checkpoint} from 'node:timers/promises';
import {fauxAssistantMessage} from '@earendil-works/pi-ai';
import {fetch as send} from 'undici';
import type {Exchange} from '../src/server/session-sync/protocol.ts';
import type {Connector} from '../src/store/session-sync.ts';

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
const {watchPeer,sendExchange}=await import('../src/server/session-sync/transport.ts');
const {connector,offer,peers,update,remove}=await import('../src/server/session-sync/state.ts');
const {userPaths}=await import('../config.ts');
const {runAs}=await import('../src/core/user-context.ts');
const {assertWorkspaceWrite,claimWorkspaceUse,withArchiveCut,withWorkspaceUse,workspaceOwner}=await import('../src/core/workspace-use.ts');
const {newUserMessage}=await import('../src/core/native-messages.ts');
const {beginTurn,endTurn}=await import('../src/server/turn-liveness.ts');
const {heavy}=await import('../src/store/learning-archives/capacity.ts');
const {readArchive}=await import('../src/server/learning-archives/codec.ts');
const {ensureRecovered}=await import('../src/server/learning-archives/recovery.ts');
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

test('watch uses the pinned outbound grant, sends only the origin and cursor, and renews on idle',async()=>{
	const peer={origin:'https://host.invalid',token:token(),remoteOriginId:randomUUID()},originId=randomUUID();
	let cursor:string|null=null;
	const reply={v:1,op:'watch',originId:peer.remoteOriginId};
	for(const offerIds of [null,[],[randomUUID()],Array.from({length:256},()=>randomUUID())]) {
		const next={...reply,cursor:randomUUID(),offerIds};
		safeFetchOverride.current=async(url,init)=>{
			assert.equal(String(url),peer.origin+'/api/session-sync');assert.equal(init.method,'POST');
			assert.equal(init.redirect,'error');assert.equal(init.cache,'no-store');assert.equal(init.credentials,'omit');
			const headers=new Headers(init.headers);
			assert.ok(headers.get('authorization')==='Bearer '+peer.token&&!headers.has('cookie'));
			assert.equal(headers.get('content-type'),'application/json');
			assert.deepEqual(JSON.parse(String(init.body)),{v:1,op:'watch',originId,cursor});
			return Response.json(next);
		};
		assert.deepEqual(await watchPeer(peer,originId,cursor,signal),next);
		cursor=next.cursor;
	}
	safeFetchOverride.current=async()=>new Response(null,{status:204});
	assert.equal(await watchPeer(peer,originId,cursor,signal),undefined);
	await assert.rejects(watchPeer(peer,originId,null,signal),{code:'peer_unavailable'});
	const controller=new AbortController(),started=Promise.withResolvers<void>(),pending=Promise.withResolvers<Response>();
	safeFetchOverride.current=async(_,init)=>{
		init.signal!.addEventListener('abort',()=>pending.reject(Error('disconnected')),{once:true});
		started.resolve();return pending.promise;
	};
	const waiting=watchPeer(peer,originId,cursor,controller.signal);
	await started.promise;controller.abort();await assert.rejects(waiting,{code:'peer_unavailable'});
});

test('watch rejects invalid replies before trusting hints or accepting a legacy refusal',async()=>{
	const peer={origin:'https://host.invalid',token:token(),remoteOriginId:randomUUID()};
	const originId=randomUUID(),cursor=randomUUID(),id=randomUUID();
	const next={v:1,op:'watch',originId:peer.remoteOriginId,cursor:randomUUID(),offerIds:[id]};
	const legacy={code:'invalid_body',error:'Invalid sync request.'},busy={code:'sync_busy',error:'Busy'};
	function watch(response:Response) {
		safeFetchOverride.current=async()=>response;
		return watchPeer(peer,originId,cursor,signal);
	}
	assert.equal(await watch(Response.json(legacy,{status:400})),'unsupported');
	safeFetchOverride.current=async()=>Response.json(legacy,{status:400});
	await assert.rejects(sendExchange(peer,{},signal),{code:'invalid_body'});
	await assert.rejects(watch(Response.json(busy,{status:409})),{code:'sync_busy'});
	await assert.rejects(watch(Response.json({...next,originId:randomUUID()})),{code:'origin_mismatch'});
	await assert.rejects(watch(Response.json({code:'origin_mismatch',error:'Changed'},{status:409})),{code:'origin_mismatch'});
	await assert.rejects(watch(new Response(null,{status:401})),{code:'peer_unauthorized'});
	await assert.rejects(watch(new Response(null,{status:403})),{code:'forbidden'});
	for(const patch of [{v:2},{op:'exchange'},{extra:true},{originId:'bad'},{cursor},{cursor:null},{cursor:'bad'},
		{offerIds:undefined},{offerIds:[id,id]},{offerIds:['bad']},{offerIds:Array.from({length:257},()=>randomUUID())}]) {
		await assert.rejects(watch(Response.json({...next,...patch})),{code:'peer_unavailable'});
	}
	for(const status of [200,400,409]) {
		const body=status===200?next:status===400?legacy:busy;
		for(const response of [new Response(JSON.stringify(body),{status}),
			new Response('{',{status,headers:{'content-type':'application/json'}}),
			Response.json(body,{status,headers:{'content-length':String(4*1024*1024+1)}})]) {
			await assert.rejects(watch(response),{code:'peer_unavailable'});
		}
	}
	for(const status of [400,409]) {
		const body=status===400?legacy:busy;
		for(const invalid of [{...body,error:42},{...body,extra:true},{code:body.code},status===400?busy:legacy]) {
			await assert.rejects(watch(Response.json(invalid,{status})),{code:'peer_unavailable'});
		}
	}
	for(const response of [Response.json(legacy),Response.json(next,{status:201}),Response.json(busy,{status:503})]) {
		await assert.rejects(watch(response),{code:'peer_unavailable'});
	}
});

function post(body:object) {
	return POST(new Request('http://localhost/api/session-sync/peers',{method:'POST',headers:{'content-type':'application/json'},
		body:JSON.stringify(body)}));
}
function refusal(code:string,status=409) {
	return Response.json({code,error:'Refused',...(code==='upload_offset'&&{nextOffset:0})},{status});
}
const idle=()=>new Response(null,{status:204});
interface Poll {cursor:string|null;signal:AbortSignal;reply:(response:Response)=>void;disconnect:()=>void}

// Only replace the HTTPS hop. Exchanges grant consent, pulls report no remote
// delta and small archives fit in one chunk. A held request is an explicit fence.
class Host {
	readonly originId=randomUUID();
	readonly origin:string;
	id!:string;
	private calls:string[]=[];
	private waiting=Promise.withResolvers<Poll>();
	watches=0;
	acks:Exchange['acks']=[];
	exchange?:(data:Exchange,signal:AbortSignal)=>Response|Promise<Response>;
	pull?:(offerId:string)=>Response;
	push?:(offerId:string,delivery:string,bytes:Uint8Array)=>Response|void;
	constructor(readonly name:string) {this.origin=`https://${name}.invalid`;}
	async pair() {
		await connect(this.name,this.origin,token());
		this.id=(await peers()).find(p=>p.name===this.name)!.id;
		this.expect('exchange');
	}
	async state() {return connector(await peers(),this.id);}
	mode(mode:Connector['automatic']) {return update(list=>{connector(list,this.id).automatic=mode;});}
	expect(...calls:string[]) {assert.deepEqual(this.calls.splice(0),calls,this.name);}
	async poll(cursor:string|null=null) {
		const poll=await this.waiting.promise;
		this.waiting=Promise.withResolvers<Poll>();
		assert.equal(poll.cursor,cursor);assert.ok(!poll.signal.aborted);
		return poll;
	}
	async change(poll:Poll,offerIds:string[]|null,originId:string=this.originId) {
		const cursor=randomUUID();
		poll.reply(Response.json({v:1,op:'watch',originId,cursor,offerIds}));
		await checkpoint();return cursor;
	}
	private decisions(data:Exchange) {
		return Response.json({v:1,op:'exchange',originId:this.originId,allow:'both',offers:[],closed:[],
			accepted:data.offers.map(s=>s.offerId),acks:this.acks});
	}
	hold() {
		const started=Promise.withResolvers<{signal:AbortSignal;assertWrite:()=>void}>(),release=Promise.withResolvers<Response|undefined>();
		this.exchange=(data,signal)=>{
			delete this.exchange;started.resolve({signal,assertWrite:AsyncLocalStorage.bind(assertWorkspaceWrite)});
			return release.promise.then(reply=>reply??this.decisions(data));
		};
		return {started:started.promise,release:(reply?:Response)=>release.resolve(reply)};
	}
	async request(init:RequestInit) {
		const headers=new Headers(init.headers),signal=init.signal!;
		assert.equal(init.redirect,'error');assert.equal(init.cache,'no-store');assert.equal(init.credentials,'omit');
		assert.ok(headers.has('authorization')&&!headers.has('cookie'));
		if(typeof init.body!=='string') {
			const id=headers.get('x-lh-offer')!,received=headers.get('x-lh-delivery')!;
			this.calls.push('push:'+id);
			assert.equal(headers.get('content-type'),'application/octet-stream');assert.ok(init.body instanceof Uint8Array);
			assert.equal(headers.get('x-lh-offset'),'0');assert.equal(headers.get('x-lh-size'),String(init.body.length));
			return this.push?.(id,received,init.body)??Response.json({nextOffset:init.body.length,received});
		}
		const body=JSON.parse(init.body);
		if(body.op==='watch') {
			this.watches++;
			const response=Promise.withResolvers<Response>(),disconnect=()=>response.reject(Error('Disconnected'));
			signal.addEventListener('abort',disconnect,{once:true});
			this.waiting.resolve({cursor:body.cursor,signal,reply:response.resolve,disconnect});
			try {return await response.promise;}finally {signal.removeEventListener('abort',disconnect);}
		}
		if(body.op==='pull') {
			this.calls.push('pull:'+body.offerId);
			return this.pull?.(body.offerId)??idle();
		}
		assert.equal(body.op,'exchange');this.calls.push('exchange');
		return this.exchange?.(body,signal)??this.decisions(body);
	}
}

test('automatic sync follows settled changes, retains busy work, retries selectively and sweeps missed edits',async t=>{
	const live=new Host('live'),off=new Host('disabled'),legacy=new Host('legacy');
	const hosts=[live,off,legacy];
	safeFetchOverride.current=async(url,init)=>{
		const host=hosts.find(h=>url===h.origin+'/api/session-sync');assert.ok(host);
		return host.request(init);
	};
	await live.pair();await off.pair();await off.mode('off');
	chatStore.createChat('First');chatStore.createChat('Second');
	const enabled=await post({op:'autoOffer',peerId:live.id,enabled:true});
	assert.equal(enabled.status,200);
	const [a,b]=(await live.state()).shares;assert.ok(a&&b);
	assert.deepEqual((await enabled.json()).peers[0].shares.map((s:{chatId:string})=>s.chatId),[a.chatId,b.chatId]);
	const pullA='pull:'+a.offerId,pullB='pull:'+b.offerId,pushA='push:'+a.offerId,pushB='push:'+b.offerId;

	const epoch=Date.now();
	t.mock.timers.enable({apis:['Date','setInterval','setTimeout'],now:epoch});
	const intervals=t.mock.method(globalThis,'setInterval');
	// Preserve the registering scope like real Node timers, even when tick()
	// runs in a different request or after an archive cut invalidates a lease.
	const schedule=globalThis.setTimeout;
	const timers=t.mock.method(globalThis,'setTimeout',(fn:(...args:unknown[])=>void,ms:number,...args:unknown[])=>
		schedule(AsyncLocalStorage.bind(fn),ms,...args));
	const tick=(ms:number)=>t.mock.timers.tick(ms);
	// Observe the existing owner gate, not timestamps or an arbitrary number of
	// event-loop turns. Its release follows the final durable result write.
	const {busy}=(process as typeof process & {__lhSyncRuns:{busy:Map<string,string>}}).__lhSyncRuns;
	const starts=t.mock.method(busy,'set'),unlock=busy.delete.bind(busy);
	const completions=new Map<string,Array<()=>void>>();
	t.mock.method(busy,'delete',(owner:string)=>{
		const id=busy.get(owner)!,released=unlock(owner);
		completions.get(id)?.shift()?.();return released;
	});
	function quiet(ms:number) {
		const before=starts.mock.callCount();tick(ms);
		assert.equal(starts.mock.callCount(),before,`unexpected dispatch at +${Date.now()-epoch} ms`);
	}
	async function finished(...links:Host[]) {
		await Promise.all(links.map(({id})=>{
			const fence=Promise.withResolvers<void>();
			if(!completions.has(id))completions.set(id,[]);
			completions.get(id)!.push(fence.resolve);return fence.promise;
		}));
		// Let the scheduler process the outcome and arm any retry before ticking.
		await checkpoint();
	}
	async function runIn(ms=500,...links:Host[]) {
		if(ms)quiet(ms-1);
		const done=links.length?finished(...links):finished(live);
		tick(ms?1:0);await done;
	}

	// Boot does not await the held watch. Its first full reply, if early,
	// shares one dispatch with catch-up. Renewals never touch run status.
	await Promise.all([initializeSessionSync(),initializeSessionSync()]);
	assert.equal(intervals.mock.callCount(),1);assert.equal(intervals.mock.calls[0]!.arguments[1],300_000);
	let cursor=await live.change(await live.poll(),null);
	await runIn(0);
	live.expect('exchange',pullA,pullB,pushA,pushB);
	const initial=await live.state();assert.ok(initial.shares.every(s=>s.base&&s.clean));
	for(let count=1;count<=3;count++) {
		assert.equal(timers.mock.calls.at(-1)?.arguments[1],500);
		quiet(499);assert.equal(live.watches,count);quiet(1);
		const wait=await live.poll(cursor);wait.reply(idle());await checkpoint();
	}
	quiet(500);let poll=await live.poll(cursor);
	assert.equal((await live.state()).lastRunAt,initial.lastRunAt);live.expect();off.expect();assert.equal(off.watches,0);

	// An unrelated live turn would make an accidental second capture fail.
	assert.ok(beginTurn(b.chatId));
	try {
		chatStore.renameChat(a.chatId,'Edited');await runIn();
		live.expect('exchange',pullA,pushA);
		assert.deepEqual((await live.state()).lastResult,{pulled:0,pushed:1,unchanged:1,conflicts:0,failed:0});
	} finally {endTurn(b.chatId);}
	for(let i=0;i<5;i++) {
		if(i)quiet(400);
		chatStore.renameChat(a.chatId,'Burst '+i);
	}
	await runIn(400);live.expect('exchange',pullA,pushA); // 2 s hard bound

	// Edits and remote hints arriving during an automatic pass must union in
	// exactly one retained pass; an unknown offer is not transfer authority.
	const first=live.hold(),both=finished(live,live);
	chatStore.renameChat(a.chatId,'Before dispatch');tick(500);await first.started;
	await assert.rejects(runPeerSync(off.id,'pull',signal),{code:'sync_busy'});
	chatStore.renameChat(b.chatId,'During');chatStore.renameChat(b.chatId,'During again');
	cursor=await live.change(poll,[a.offerId,randomUUID()]);quiet(0);poll=await live.poll(cursor);quiet(500);
	first.release();await both;
	live.expect('exchange',pullA,pushA,'exchange',pullA,pullB,pushB);quiet(2000);

	// Neither durable prefixes nor turn-settled end the outer workspace lease.
	const release=claimWorkspaceUse(),question=newUserMessage('Explain the result');
	const answer={...fauxAssistantMessage('Final answer'),id:'answer'};
	assert.ok(beginTurn(a.chatId));
	try {
		chatStore.saveMessages(a.chatId,[question]);quiet(500);
		// A control wake can still exchange decisions without sending a prefix.
		cursor=await live.change(poll,[]);await runIn();poll=await live.poll(cursor);live.expect('exchange');
		chatStore.saveMessages(a.chatId,[question,answer]);quiet(500);
		endTurn(a.chatId);quiet(500);live.expect();
	} finally {endTurn(a.chatId);release();}
	const zip=join(root,'turn.zip');live.push=(_id,_delivery,bytes)=>writeFileSync(zip,bytes);
	await runIn();delete live.push;live.expect('exchange',pullA,pushA);
	const snapshot=await readArchive(zip,mkdtempSync(join(root,'decode-')),signal);
	const record=snapshot.records.find(r=>r.kind==='chat')!;
	assert.equal(record.id,a.chatId);assert.deepEqual(JSON.parse(readFileSync(record.file,'utf8')).messages,[question,answer]);

	// Per-offer failures resolve the run. Retry only transient rows and keep
	// the permanent failure visible through unrelated successful attempts.
	chatStore.renameChat(a.chatId,'Back pressure');chatStore.renameChat(b.chatId,'Invalid on host');
	live.pull=id=>id===a.offerId?refusal('workspace_busy',423):refusal('invalid_archive',422);
	await runIn();live.expect('exchange',pullA,pullB);
	assert.equal((await live.state()).lastResult?.failed,2);
	live.pull=()=>refusal('preview_stale');await runIn(1000);live.expect('exchange',pullA);
	assert.equal((await live.state()).shares[0]?.lastError,'preview_stale');
	delete live.pull;
	await heavy(()=>runIn(2000));live.expect('exchange',pullA);
	assert.equal((await live.state()).shares[0]?.lastError,'archive_capacity');
	let releaseLate!:()=>void;
	live.pull=()=>{releaseLate=claimWorkspaceUse();return idle();};
	try {await runIn(4000);}finally {releaseLate();}
	live.expect('exchange',pullA);assert.equal((await live.state()).shares[0]?.lastError,'workspace_busy');
	live.pull=()=>refusal('sync_busy');await runIn(5000);live.expect('exchange',pullA);
	delete live.pull;await runIn(5000);live.expect('exchange',pullA,pushA);
	assert.deepEqual((await live.state()).shares.map(s=>s.lastError),[undefined,'invalid_archive']);quiet(10_000);

	// Restart from exchange on bad offset or lost ACK. A peer receipt for
	// the committed upload must suppress another ZIP on recovery.
	chatStore.renameChat(b.chatId,'Retry on real edit');
	live.push=()=>refusal('upload_offset');await runIn();live.expect('exchange',pullB,pushB);
	live.push=(offerId,received)=>{live.acks=[{offerId,received}];throw Error('Lost ACK');};
	await runIn(1000);live.expect('exchange',pullB,pushB);
	const pending=(await live.state()).shares[1]!.pending!;assert.equal(pending.deliveryId,live.acks[0]!.received);
	delete live.push;await runIn(2000);live.expect('exchange',pullB);live.acks=[];
	const recovered=(await live.state()).shares[1]!;
	assert.equal(recovered.pending,undefined);assert.equal(recovered.clean,pending.revision);assert.equal(recovered.lastError,undefined);

	// A run-level refusal must restore the attempted selection without erasing
	// edits that arrived while the exchange was pending.
	const refused=live.hold(),failed=finished(live);
	chatStore.renameChat(a.chatId,'Attempted');tick(500);await refused.started;
	chatStore.renameChat(b.chatId,'Newer work');refused.release(refusal('workspace_busy',423));await failed;
	live.expect('exchange');await runIn(1000);live.expect('exchange',pullA,pullB,pushA,pushB);

	// Malformed replies and contention back off without advancing the cursor;
	// a valid timeout resets the sequence without triggering an exchange.
	for(const [index,delay] of [1,2,4,8,16,30,30].entries()) {
		const before=live.watches;
		if(index===0)poll.reply(Response.json({v:1,op:'watch',originId:live.originId,cursor:randomUUID(),offerIds:['invalid']}));
		else if(index===1)poll.reply(Response.json({code:'invalid_body'},{status:400}));
		else if(index===2)poll.reply(refusal('sync_busy'));
		else poll.disconnect();
		await checkpoint();assert.equal(timers.mock.calls.at(-1)?.arguments[1],delay*1000);
		quiet(delay*1000-1);assert.equal(live.watches,before);quiet(1);poll=await live.poll(cursor);
	}
	poll.reply(idle());await checkpoint();quiet(500);poll=await live.poll(cursor);
	poll.disconnect();await checkpoint();quiet(1000);poll=await live.poll(cursor);live.expect();

	// A newly paired legacy host still takes local offers. Only the safety
	// sweep probes watch again, and one offline peer cannot starve the other.
	await legacy.pair();(await legacy.poll()).reply(refusal('invalid_body',400));await checkpoint();
	await runIn(0,legacy);legacy.expect('exchange');
	await offer(legacy.id,[a.chatId]);await runIn(500,legacy);
	const other=(await legacy.state()).shares[0]!.offerId;
	legacy.expect('exchange','pull:'+other,'push:'+other);
	const missed={...chatStore.getChat(b.chatId)!,title:'Missed signal'};
	writeFileSync(join(userPaths().chats,b.chatId+'.json'),JSON.stringify(missed));
	live.exchange=()=>{throw Error('Offline');};
	quiet(epoch+299_999-Date.now());assert.equal(legacy.watches,1);
	await runIn(1,live,legacy);live.expect('exchange');legacy.expect('exchange','pull:'+other);
	assert.equal((await live.state()).lastError,'peer_unavailable');assert.equal((await legacy.state()).lastResult?.failed,0);
	const probe=await legacy.poll();delete live.exchange;
	await runIn(1000);live.expect('exchange',pullA,pullB,pushB);
	await legacy.change(probe,null,randomUUID());
	const mismatch=await legacy.state();assert.equal(mismatch.automatic,'off');assert.equal(mismatch.lastError,'origin_mismatch');
	await remove(legacy.id);

	// Auto-offer discovery is a decision wake. An acceptance learned in the
	// exchange still sends that lesson, not every other accepted share.
	const later=chatStore.createChat('After startup');await runIn();
	const added=(await live.state()).shares.find(s=>s.chatId===later.id)!;
	live.expect('exchange','pull:'+added.offerId,'push:'+added.offerId);
	assert.equal(added.state,'accepted');
	const manual=live.hold(),running=runPeerSync(live.id,'pull',signal);await manual.started;
	await assert.rejects(runPeerSync(off.id,'push',signal),{code:'sync_busy'});
	chatStore.renameChat(b.chatId,'While manual');quiet(500);
	const drain=finished(live,live);manual.release();await running;await drain;
	live.expect('exchange',pullA,pullB,'pull:'+added.offerId,'exchange',pullB,pushB);

	// Off cancels a waiting watch and pending work, but never an explicit run.
	const allowed=live.hold(),explicit=runPeerSync(live.id,'pull',signal),{signal:manualSignal}=await allowed.started;
	chatStore.renameChat(a.chatId,'Off before dispatch');await live.mode('off');
	assert.ok(poll.signal.aborted);assert.ok(!manualSignal.aborted);allowed.release();await explicit;
	quiet(2000);live.expect('exchange',pullA,pullB,'pull:'+added.offerId);
	await live.mode('both');poll=await live.poll();
	// This first cursor arrives after dispatch, so it needs a second pass.
	await runIn(0);live.expect('exchange',pullA,pullB,'pull:'+added.offerId,pushA);
	cursor=await live.change(poll,null);await runIn();poll=await live.poll(cursor);
	live.expect('exchange',pullA,pullB,'pull:'+added.offerId);

	// A late denial from a superseded generation cannot disable its successor.
	const old=live.hold(),cancelled=finished(live);
	chatStore.renameChat(a.chatId,'Narrow direction');tick(500);const {signal:oldSignal}=await old.started;
	await live.mode('pull');assert.ok(oldSignal.aborted&&poll.signal.aborted);
	old.release(new Response(null,{status:401}));await cancelled;
	poll=await live.poll();await runIn(0);live.expect('exchange','exchange',pullA,pullB,'pull:'+added.offerId);
	assert.equal((await live.state()).automatic,'pull');
	poll.reply(new Response(null,{status:401}));await checkpoint();
	const denied=await live.state();assert.equal(denied.automatic,'off');assert.equal(denied.lastError,'peer_unauthorized');
	const attempts=live.watches;quiet(30_000);live.expect();assert.equal(live.watches,attempts);
	await remove(live.id);
	await off.mode('both');const removed=await off.poll();await remove(off.id);
	assert.ok(removed.signal.aborted);quiet(300_000);off.expect();assert.equal(off.watches,1);

	// Keep the browser route's peer denial distinct from browser sign-out.
	await off.pair();await off.poll();off.exchange=()=>new Response(null,{status:401});
	const response=await post({op:'run',peerId:off.id,direction:'pull'});
	assert.equal(response.status,502);assert.equal((await response.json()).code,'peer_unauthorized');
	assert.equal((await off.state()).automatic,'off');await remove(off.id);delete off.exchange;

	// A hashed hosted owner signals under a lease. A later cut expires the
	// request, but not the scheduler: even another owner's tick can publish.
	process.env.LH_OIDC_ISSUER='https://issuer.invalid';
	t.after(()=>{delete process.env.LH_OIDC_ISSUER;});
	const user={sub:'organization|learner@example.invalid'},otherUser={sub:'other'};
	const lesson=await runAs(user,async()=>{
		await ensureRecovered();await live.pair();const chat=chatStore.createChat('Hosted');
		await offer(live.id,[chat.id]);return chat;
	});
	const hosted=await live.poll();await runIn(0);
	const share=(await runAs(user,()=>live.state())).shares[0]!;
	live.expect('exchange','pull:'+share.offerId,'push:'+share.offerId);
	let stale!:()=>void;
	await runAs(user,()=>withWorkspaceUse(()=>{
		stale=AsyncLocalStorage.bind(assertWorkspaceWrite);chatStore.renameChat(lesson.id,'Settled');
	}));
	await runAs(user,()=>withArchiveCut(async()=>{}));assert.throws(stale,{code:'workspace_busy'});
	const held=live.hold(),settled=finished(live);
	runAs(otherUser,()=>tick(500));(await held.started).assertWrite();
	// The first owner's hung exchange must not hold a second owner's queue.
	await runAs(otherUser,async()=>{
		await ensureRecovered();await legacy.pair();const waiting=await legacy.poll();
		await runIn(0,legacy);legacy.expect('exchange');assert.equal((await legacy.state()).lastResult?.failed,0);
		await remove(legacy.id);assert.ok(waiting.signal.aborted);
	});
	held.release();await settled;
	live.expect('exchange','pull:'+share.offerId,'push:'+share.offerId);
	await runAs(user,async()=>{
		assert.ok(workspaceOwner().startsWith('user:u_'));assert.equal((await live.state()).lastResult?.pushed,1);
		await remove(live.id);
	});
	assert.ok(hosted.signal.aborted);
});
