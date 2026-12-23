import {AsyncLocalStorage} from 'node:async_hooks';
import type {SyncDirection,SyncRunResult} from '../../core/session-sync.ts';
import {LOCAL_USER,runAs} from '../../core/user-context.ts';
import {workspaceBlocked,workspaceInUse,workspaceOwner} from '../../core/workspace-use.ts';
import {needsPairing,requireSync,safeFailure} from './errors.ts';
import {installAutomaticSink,mergeHints,type Hint} from './signals.ts';
import {connector,localOrigin,peers,update} from './state.ts';
import {watchPeer} from './transport.ts';

export type Retry='local'|'remote';
export function retryKind(code:string):Retry|undefined {
	if(['workspace_busy','preview_stale','archive_capacity','sync_busy'].includes(code))return 'local';
	if(code==='peer_unavailable'||code==='upload_offset')return 'remote';
}
export interface Outcome {
	result:SyncRunResult;
	retry?:{kind:Retry;hint:Hint};
	announce:boolean;
}
type Execute=(id:string,mode:SyncDirection,signal:AbortSignal,hint:Hint)=>Promise<Outcome>;
interface Pending {
	hint:Set<string>|null;first:number;decisions:boolean;timer?:NodeJS.Timeout;urgent:boolean;
}
interface Queue {owner:string;links:Map<string,Link>;ready:Set<Link>;draining:boolean}
interface Link {
	queue:Queue;id:string;mode:SyncDirection;controller:AbortController;
	pending?:Pending;retryMs:number;
	cursor:string|null;watchTimer?:NodeJS.Timeout;watchMs:number;unsupported:boolean;
}

/** Only created by the process-wide boot promise. No request or store callback
 * owns a watch, timer or run, including the lease in its async context. */
export function startScheduler(busy:ReadonlyMap<string,string>,execute:Execute) {
	const clean=AsyncLocalStorage.snapshot();
	const owners=new Map<string,Queue>();
	function scoped(owner:string,fn:()=>void) {
		if(owner!=='local'&&!owner.startsWith('user:'))return;
		clean(()=>runAs(owner==='local'?LOCAL_USER:{sub:owner.slice(5)},()=>{
			if(workspaceOwner()===owner)fn();
		}));
	}
	function current(link:Link) {return link.queue.links.get(link.id)===link;}

	function schedule(link:Link,batch:Pending,delay:number) {
		clearTimeout(batch.timer);
		batch.timer=setTimeout(()=>{
			if(!current(link)||link.pending!==batch)return;
			link.queue.ready.add(link);drain(link.queue.owner);
		},delay).unref();
	}
	function enqueue(link:Link,hint:Hint,delay?:number) {
		const now=Date.now();
		const batch=link.pending??={first:now,hint:new Set<string>(),decisions:false,urgent:false};
		batch.hint=mergeHints(batch.hint,hint);
		if(hint?.size===0)batch.decisions=true;
		if(link.queue.ready.has(link)||batch.urgent&&delay!==0)return;
		batch.urgent=delay!==undefined;
		schedule(link,batch,delay??Math.max(0,Math.min(500,batch.first+2000-now)));
	}
	async function run(link:Link,batch:Pending) {
		let retry:Outcome['retry'];
		try {
			const outcome=await execute(link.id,link.mode,link.controller.signal,batch.hint);
			if(!current(link))return;
			if(outcome.announce)enqueue(link,new Set());
			retry=outcome.retry;
		} catch(e) {
			if(!current(link))return;
			const kind=retryKind(safeFailure(e).code);
			if(kind)retry={kind,hint:batch.hint};
		}
		if(!retry) {link.retryMs=0;return;}
		link.retryMs=Math.min(link.retryMs*2||1000,retry.kind==='local'?5000:30_000);
		enqueue(link,retry.hint,link.retryMs);
	}
	async function consume(queue:Queue) {
		try {
			while(queue.ready.size&&!busy.has(queue.owner)) {
				const link=queue.ready.values().next().value!;
				queue.ready.delete(link);
				const batch=link.pending!;
				if(workspaceBlocked()) {delete link.pending;continue;}
				if(batch.hint?.size!==0&&workspaceInUse()) {
					// Decisions (especially a stop) must pass a deferred content batch.
					schedule(link,batch,500);
					if(!batch.decisions)continue;
					batch.decisions=false;
					await run(link,{...batch,hint:new Set()});
				} else {
					delete link.pending;
					await run(link,batch);
				}
			}
		} finally {queue.draining=false;}
	}
	function drain(owner:string) {
		const queue=owners.get(owner);
		if(!queue?.ready.size||queue.draining||busy.has(owner))return;
		scoped(owner,()=>{
			queue.draining=true;
			void consume(queue).catch(()=>{/* Isolate a failed workspace from all other owners. */});
		});
	}

	// Do not retain the registry (or even this peer's shares) across a long poll.
	async function remote(link:Link) {
		const {origin,token,remoteOriginId,automatic}=connector(await peers(),link.id);
		requireSync(automatic===link.mode,'selection_stale');
		return {origin,token,remoteOriginId,originId:await localOrigin()};
	}
	async function watch(link:Link) {
		if(!current(link)||workspaceBlocked())return;
		const target=await remote(link);
		if(!current(link))return;
		const start=Date.now();
		const reply=await watchPeer(target,target.originId,link.cursor,link.controller.signal);
		if(!current(link))return;
		link.watchMs=0;
		if(reply==='unsupported') {link.unsupported=true;return;}
		if(reply) {
			enqueue(link,reply.offerIds&&new Set(reply.offerIds));
			link.cursor=reply.cursor;
		}
		link.watchTimer=setTimeout(()=>poll(link),Math.max(0,start+500-Date.now())).unref();
	}
	function disable(link:Link,code:string) {
		void update(list=>{
			requireSync(current(link),'selection_stale');
			const p=connector(list,link.id);
			p.automatic='off';p.lastError=code;
		}).catch(e=>{
			// A concurrent cut must not turn a definitive denial into another dial.
			if(current(link)&&safeFailure(e).code==='workspace_busy') {
				link.watchTimer=setTimeout(()=>disable(link,code),1000).unref();
			}
		});
	}
	function poll(link:Link) {
		void watch(link).catch(e=>{
			if(!current(link))return;
			const {code}=safeFailure(e);
			if(needsPairing(code))return disable(link,code);
			link.watchMs=Math.min(link.watchMs*2||1000,30_000);
			link.watchTimer=setTimeout(()=>poll(link),link.watchMs).unref();
		});
	}
	installAutomaticSink({
		configure(owner,id,mode) {
			let queue=owners.get(owner);
			const previous=queue?.links.get(id);
			if(previous&&queue) {
				queue.links.delete(id);queue.ready.delete(previous);
				clearTimeout(previous.watchTimer);clearTimeout(previous.pending?.timer);
				previous.controller.abort();
			}
			if(mode==='off') {
				if(!queue?.links.size)owners.delete(owner);
				return;
			}
			if(!queue)owners.set(owner,queue={owner,links:new Map(),ready:new Set(),draining:false});
			const link:Link={queue,id,mode,controller:new AbortController(),cursor:null,watchMs:0,retryMs:0,unsupported:false};
			queue.links.set(id,link);
			scoped(owner,()=>{enqueue(link,null,0);poll(link);});
		},
		wake(owner,id,hint) {
			const link=owners.get(owner)?.links.get(id);
			if(link)scoped(owner,()=>enqueue(link,hint));
		},
	});
	setInterval(()=>{
		for(const [owner,queue] of owners)scoped(owner,()=>{
			for(const link of queue.links.values()) {
				enqueue(link,null,0);
				if(link.unsupported) {link.unsupported=false;poll(link);}
			}
		});
	},300_000).unref();
	return drain;
}
