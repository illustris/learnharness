import {randomUUID} from 'node:crypto';
import type {SyncDirection,SyncRunResult} from '../../core/session-sync.ts';
import {LOCAL_USER,runAs} from '../../core/user-context.ts';
import {workspaceOwner} from '../../core/workspace-use.ts';
import {digest} from '../../store/learning-archives/records.ts';
import {permits,tokenPattern,type Connector,type Peer,type Share} from '../../store/session-sync.ts';
import {ensureSyncOrigin} from '../learning-archives/origin.ts';
import {ensureRecovered,forEachWorkspace} from '../learning-archives/recovery.ts';
import {failure,requireSync,safeFailure} from './errors.ts';
import {merge} from './protocol.ts';
import {activity,connectors,end,envelope,findPeer,linkName,live,loadOwner,localOrigin,locked,peers,update} from './state.ts';
import {publicOrigin,pull,push,sendExchange} from './transport.ts';

interface Runs {busy:Map<string,string>;boot?:Promise<void>}
const shared=process as typeof process & {__lhSyncRuns?:Runs};
const runs:Runs=shared.__lhSyncRuns??={busy:new Map()};
export function needsPairing(error?:string) {
	return error==='origin_mismatch'||error==='peer_unauthorized'||error==='forbidden';
}
export function running(peerId:string) {return runs.busy.get(workspaceOwner())===peerId;}
export function connector(list:Peer[],id:string) {
	const p=findPeer(list,id);requireSync(p.role==='connector','forbidden');return p;
}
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
	await loadOwner(peerId);
	const p=connector(await peers(),peerId),originId=await localOrigin();
	const request=envelope(p,originId);
	const reply=await sendExchange(p,request,signal);
	signal.throwIfAborted();
	const peer=await update(async list=>{
		const now=connector(list,peerId);
		requireSync(now.origin===p.origin&&now.token===p.token&&await localOrigin()===originId,'origin_mismatch');
		await merge(now,reply,originId);return now;
	});
	const announced=new Set(request.accepted);
	const unannounced=(s:Share)=>s.source==='host'&&s.state==='accepted'&&!announced.has(s.offerId);
	return {peer,unannounced};
}
async function sync(peerId:string,direction:SyncDirection,signal:AbortSignal) {
	const initial=connector(await peers(),peerId);
	requireSync(permits(initial.allow,direction),'forbidden');
	if(needsPairing(initial.lastError))throw failure(initial.lastError);
	const conflicts=new Set(initial.shares.filter(s=>s.state==='conflict').map(s=>s.offerId));
	const result:SyncRunResult={pushed:0,pulled:0,unchanged:0,conflicts:0,failed:0};
	const skipped=new Set<string>();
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
				const ref={peerId,offerId:s.offerId,originId:peer.remoteOriginId};
				try {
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
					else {result.failed++;errors.set(s.offerId,error.code);lastError=error.code;}
				}
			}
			if(reconcile)round=await exchange(peerId,signal);
		}
	} catch(e) {
		const error=safeFailure(e);lastError=error.code;result.failed++;throw error;
	} finally {
		await update(list=>{
			const p=connector(list,peerId);
			if(needsPairing(lastError))p.automatic='off';
			for(const s of p.shares) {
				if(s.state==='conflict'&&!conflicts.has(s.offerId))result.conflicts++;
				if(live(s)&&errors.has(s.offerId))s.lastError=errors.get(s.offerId);
			}
			p.lastError=lastError;p.lastRunAt=new Date().toISOString();p.lastResult=result;
		});
	}
	return result;
}
export async function runPeerSync(peerId:string,direction:SyncDirection,signal:AbortSignal):Promise<SyncRunResult> {
	const key=workspaceOwner();requireSync(!runs.busy.has(key),'sync_busy');
	runs.busy.set(key,peerId);
	const work=activity(peerId);
	try {
		await ensureRecovered();
		return await sync(peerId,direction,AbortSignal.any([signal,work.signal]));
	} finally {work.release();runs.busy.delete(key);}
}
async function tick() {
	// Snapshot before work: a successful state write refreshes the registry.
	for(const [key,ids] of [...connectors]) {
		if(runs.busy.has(key))continue;
		await runAs(key==='local'?LOCAL_USER:{sub:key.slice(5)},async()=>{
			for(const peerId of ids) {
				try {
					const {automatic}=connector(await peers(),peerId);
					if(automatic!=='off')await runPeerSync(peerId,automatic,new AbortController().signal);
				} catch {/* A failed peer must not disable other links. */}
			}
		});
	}
}
export function initializeSessionSync():Promise<void> {
	return runs.boot??=(async()=>{
		await forEachWorkspace(async()=>{
			try {await ensureRecovered();await loadOwner();}
			catch {/* Unsafe or blocked owners have no usable index entries. */}
		}).catch(()=>{});
		setInterval(tick,300_000).unref();
	})();
}
