import {randomUUID} from 'node:crypto';
import {emit} from '../../core/event-bus.ts';
import type {SyncDirection,SyncRunResult} from '../../core/session-sync.ts';
import {workspaceInUse,workspaceOwner} from '../../core/workspace-use.ts';
import {digest} from '../../store/learning-archives/records.ts';
import {permits,tokenPattern,type Connector,type Peer,type Share} from '../../store/session-sync.ts';
import {ensureSyncOrigin} from '../learning-archives/origin.ts';
import {ensureRecovered,forEachWorkspace} from '../learning-archives/recovery.ts';
import {failure,needsPairing,requireSync,safeFailure} from './errors.ts';
import {merge} from './protocol.ts';
import {retryKind,startScheduler,type Outcome,type Retry} from './scheduler.ts';
import type {Hint} from './signals.ts';
import {activity,connector,end,envelope,linkName,live,loadOwner,localOrigin,locked,peers,update} from './state.ts';
import {publicOrigin,pull,push,sendExchange} from './transport.ts';

interface Runs {busy:Map<string,string>;boot?:Promise<void>;drain?:(owner:string)=>void}
const shared=process as typeof process & {__lhSyncRuns?:Runs};
const runs:Runs=shared.__lhSyncRuns??={busy:new Map()};
export function running(peerId:string) {return runs.busy.get(workspaceOwner())===peerId;}
export async function connect(name:string,origin:string,token:string,signal:AbortSignal=new AbortController().signal) {
	name=linkName(name);origin=publicOrigin(origin);
	requireSync(typeof token==='string'&&tokenPattern.test(token));
	const hash=digest(token);
	function unique(list:Peer[]) {
		requireSync(!list.some(p=>(p.role==='host'?p.tokenHash:digest(p.token))===hash),'selection_stale');
	}
	unique(await peers());
	const originId=await locked(ensureSyncOrigin);
	const data=await sendExchange({origin,token},{v:1,op:'exchange',originId,offers:[],accepted:[],closed:[],acks:[]},signal);
	signal.throwIfAborted();
	await update(async list=>{
		unique(list);requireSync(await localOrigin()===originId,'origin_mismatch');
		const p:Connector={role:'connector',name,id:randomUUID(),origin,token,allow:data.allow!,automatic:data.allow!,remoteOriginId:data.originId,shares:[]};
		await merge(p,data,originId);list.push(p);
	});
}
async function exchange(peerId:string,signal:AbortSignal) {
	signal.throwIfAborted();
	await loadOwner(peerId);
	const p=connector(await peers(),peerId),originId=await localOrigin();
	const request=envelope(p,originId);
	const reply=await sendExchange(p,request,signal);
	signal.throwIfAborted();
	const peer=await update(async list=>{
		const now=connector(list,peerId);
		requireSync(now.origin===p.origin&&now.token===p.token&&await localOrigin()===originId,'origin_mismatch');
		await merge(now,reply,originId);signal.throwIfAborted();return now;
	});
	const announced=new Set(request.accepted);
	const unannounced=(s:Share)=>s.source==='host'&&s.state==='accepted'&&!announced.has(s.offerId);
	return {peer,unannounced};
}
async function sync(peerId:string,direction:SyncDirection,signal:AbortSignal,hint:Hint,automatic:boolean):Promise<Outcome> {
	const initial=connector(await peers(),peerId);
	signal.throwIfAborted();
	if(automatic)requireSync(initial.automatic===direction,'selection_stale');
	requireSync(permits(initial.allow,direction),'forbidden');
	if(needsPairing(initial.lastError))throw failure(initial.lastError);
	const conflicts=new Set(initial.shares.filter(s=>s.state==='conflict').map(s=>s.offerId));
	const result:SyncRunResult={pushed:0,pulled:0,unchanged:0,conflicts:0,failed:0};
	const skipped=new Set<string>();
	const accepted=hint&&new Set(initial.shares.filter(s=>s.state==='accepted').map(s=>s.offerId));
	const retryIds=new Set<string>();
	let retry:Retry|undefined,announce=false;
	const errors=new Map<string,string|undefined>();
	let lastError:string|undefined;
	try {
		let round=await exchange(peerId,signal);
		// A host cannot serve a new offer until it learns of our acceptance.
		// Announce once now; further arrivals wait for the next exchange.
		if(round.peer.shares.some(round.unannounced))round=await exchange(peerId,signal);
		for(const sending of [false,true]) {
			if(!permits(direction,sending?'push':'pull'))continue;
			let reconcile=false;
			const {peer,unannounced}=round;
			for(const s of peer.shares) {
				if(s.state!=='accepted'||unannounced(s)||skipped.has(s.offerId)||(sending&&!s.present))continue;
				// A hint selects among freshly negotiated shares. Newly accepted and
				// incomplete deliveries still need their first transfer or ACK.
				if(hint&&accepted?.has(s.offerId)&&s.base&&!hint.has(s.offerId))continue;
				signal.throwIfAborted();
				const ref={peerId,offerId:s.offerId,originId:peer.remoteOriginId};
				try {
					if(automatic&&workspaceInUse())throw failure('workspace_busy');
					const changed=await (sending?push:pull)(peer,ref,signal);
					if(!changed)result.unchanged++;
					else if(sending)result.pushed++;
					else {result.pulled++;reconcile=true;}
					errors.set(s.offerId,undefined);
				} catch(e) {
					const error=safeFailure(e);
					if(signal.aborted||needsPairing(error.code))throw error;
					skipped.add(s.offerId);
					if(error.code==='session_conflict') {
						await update(list=>{
							const now=connector(list,peerId).shares.find(row=>row.offerId===s.offerId);
							if(now&&live(now))end(now,'conflict');
						});
						reconcile=true;
					} else if(error.code==='not_found')reconcile=true;
					else {
						result.failed++;errors.set(s.offerId,error.code);lastError=error.code;
						const kind=retryKind(error.code);
						if(kind) {
							retryIds.add(s.offerId);
							if(retry!=='remote')retry=kind;
						}
					}
				}
			}
			if(reconcile)round=await exchange(peerId,signal);
		}
		announce=round.peer.shares.some(round.unannounced);
	} catch(e) {
		const error=safeFailure(e);lastError=error.code;result.failed++;throw error;
	} finally {
		if(automatic)signal.throwIfAborted();
		await update(list=>{
			if(automatic)signal.throwIfAborted();
			const p=connector(list,peerId);
			if(needsPairing(lastError))p.automatic='off';
			for(const s of p.shares) {
				if(s.state==='conflict'&&!conflicts.has(s.offerId))result.conflicts++;
				if(live(s)&&errors.has(s.offerId))s.lastError=errors.get(s.offerId);
			}
			p.lastError=lastError;p.lastRunAt=new Date().toISOString();p.lastResult=result;
		});
	}
	return {result,announce,retry:retry&&{kind:retry,hint:retryIds}};
}
async function execute(peerId:string,direction:SyncDirection,signal:AbortSignal,hint?:Hint):Promise<Outcome> {
	const key=workspaceOwner();requireSync(!runs.busy.has(key),'sync_busy');
	runs.busy.set(key,peerId);
	emit('session-sync-changed',{});
	const work=activity(peerId);
	try {
		await ensureRecovered();
		return await sync(peerId,direction,AbortSignal.any([signal,work.signal]),hint??null,hint!==undefined);
	} finally {
		work.release();runs.busy.delete(key);
		emit('session-sync-changed',{});
		runs.drain?.(key);
	}
}
export async function runPeerSync(peerId:string,direction:SyncDirection,signal:AbortSignal):Promise<SyncRunResult> {
	return (await execute(peerId,direction,signal)).result;
}
export function initializeSessionSync():Promise<void> {
	return runs.boot??=(async()=>{
		runs.drain=startScheduler(runs.busy,execute);
		await forEachWorkspace(async()=>{
			try {await ensureRecovered();await loadOwner();}
			catch {/* Unsafe or blocked owners have no usable index entries. */}
		}).catch(()=>{});
	})();
}
