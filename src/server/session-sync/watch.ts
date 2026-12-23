import {randomUUID} from 'node:crypto';
import {failure,requireSync} from './errors.ts';
import {installWatchSink,mergeHints,type Hint} from './signals.ts';

interface Change {cursor:string;offerIds:string[]|null}
interface Slot {
	base:string;current:string;batch:Set<string>|null;
	finish?:(change?:Change,revoked?:boolean)=>void;
}
const shared=process as typeof process & {__lhSyncWatch?:Map<string,Slot>};
const slots=shared.__lhSyncWatch??=new Map<string,Slot>();

// Pair an immutable batch with its cursor. A concurrent edit can advance the
// slot during final authorization, but the response must not acknowledge it.
function snapshot(slot:Slot):Change {
	return {cursor:slot.current,offerIds:slot.batch&&[...slot.batch]};
}
export function signalWatch(owner:string,peerId:string,hint:Hint):void {
	const slot=slots.get(owner+':'+peerId);
	if(!slot)return;
	slot.batch=mergeHints(slot.batch,hint);
	slot.current=randomUUID();
	slot.finish?.(snapshot(slot));
}
export function dropWatch(owner:string,peerId:string):void {
	const key=owner+':'+peerId,slot=slots.get(key);
	slots.delete(key);
	slot?.finish?.(undefined,true);
}

/** Called synchronously under the owner writer, only for a paired grant. */
export function waitForChange(owner:string,peerId:string,cursor:string|null,signal:AbortSignal):Promise<Change|undefined> {
	if(signal.aborted)return Promise.resolve(undefined);
	const key=owner+':'+peerId;
	let slot=slots.get(key);
	if(!slot) {
		const current=randomUUID();
		slots.set(key,slot={base:current,current,batch:new Set()});
	}
	requireSync(!slot.finish,'sync_busy');
	if(cursor!==slot.current) {
		return Promise.resolve(cursor===slot.base?snapshot(slot):{cursor:slot.current,offerIds:null});
	}
	// Presenting the current token, not sending a response, acknowledges it.
	slot.base=cursor;slot.batch=new Set();
	const {promise,resolve,reject}=Promise.withResolvers<Change|undefined>();
	const ready=slot;
	const abort=()=>finish();
	const timer=setTimeout(abort,25_000).unref();
	function finish(change?:Change,revoked=false) {
		clearTimeout(timer);signal.removeEventListener('abort',abort);
		delete ready.finish;
		if(revoked)reject(failure('unauthorized'));else resolve(change);
	}
	slot.finish=finish;
	signal.addEventListener('abort',abort,{once:true});
	return promise;
}
installWatchSink({wake:signalWatch,drop:dropWatch});
