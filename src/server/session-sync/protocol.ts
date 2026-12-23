import type {SyncDirection} from '../../core/session-sync.ts';
import {object} from '../../store/learning-archives/json.ts';
import {fileId,uuid} from '../../store/learning-archives/records.ts';
import {hashPattern,isDirection,permits,type Peer,type Share} from '../../store/session-sync.ts';
import {promote} from './archive.ts';
import {requireSync} from './errors.ts';
import {acceptIncoming,end,live,reconcile} from './state.ts';

type Offer=Pick<Share,'offerId'|'chatId'|'identity'|'title'>;
export interface Exchange {
	v:1;op:'exchange';originId:string;offers:Offer[];accepted:string[];
	closed:{offerId:string;reason:'stopped'|'conflict'}[];
	acks:{offerId:string;received:string}[];allow?:SyncDirection;
}
export function fields(value:unknown,...keys:string[]):asserts value is Record<string,unknown> {
	requireSync(object(value)&&Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k)));
}
export function id(value:unknown):value is string {return typeof value==='string'&&uuid.test(value);}
export interface WatchRequest {v:1;op:'watch';originId:string;cursor:string|null}
export interface WatchReply {v:1;op:'watch';originId:string;cursor:string;offerIds:string[]|null}
export function watchBody(value:unknown):asserts value is WatchRequest {
	fields(value,'v','op','originId','cursor');
	requireSync(value.v===1&&value.op==='watch'&&id(value.originId)&&(value.cursor===null||id(value.cursor)));
}
export function watchReply(value:unknown):asserts value is WatchReply {
	fields(value,'v','op','originId','cursor','offerIds');
	const {offerIds}=value;
	requireSync(value.v===1&&value.op==='watch'&&id(value.originId)&&id(value.cursor));
	requireSync(offerIds===null||Array.isArray(offerIds)&&offerIds.length<=256&&offerIds.every(id)&&new Set(offerIds).size===offerIds.length);
}
export function decimal(value:string|null) {
	requireSync(value!==null&&/^(0|[1-9]\d*)$/.test(value)&&Number.isSafeInteger(Number(value)));
	return Number(value);
}
export function exchangeBody(value:unknown,reply=false):asserts value is Exchange {
	fields(value,'v','op','originId','offers','accepted','closed','acks',...(reply?['allow']:[]));
	requireSync(value.v===1&&value.op==='exchange'&&id(value.originId)&&(!reply||isDirection(value.allow)));
	const {offers,accepted,closed,acks}=value;
	requireSync(Array.isArray(offers)&&Array.isArray(accepted)&&Array.isArray(closed)&&Array.isArray(acks));
	const decisions=new Set<string>(),chats=new Set<string>(),seen=new Set<string>();
	function unique(key:unknown) {requireSync(id(key)&&!decisions.has(key));decisions.add(key);}
	for(const row of closed) {
		fields(row,'offerId','reason');unique(row.offerId);
		requireSync(row.reason==='stopped'||row.reason==='conflict');
	}
	for(const key of accepted)unique(key);
	for(const row of offers) {
		fields(row,'offerId','chatId','identity','title');unique(row.offerId);
		requireSync(typeof row.chatId==='string'&&fileId.test(row.chatId)&&!chats.has(row.chatId)&&
			typeof row.identity==='string'&&hashPattern.test(row.identity)&&typeof row.title==='string');
		chats.add(row.chatId);
	}
	for(const row of acks) {
		fields(row,'offerId','received');requireSync(id(row.offerId)&&id(row.received)&&!seen.has(row.offerId));
		seen.add(row.offerId);
	}
}

/** Only mutate a fresh, locked copy. Any bad decision aborts the entire exchange. */
export async function merge(p:Peer,remote:Exchange,originId:string) {
	requireSync(remote.originId!==originId&&(!p.remoteOriginId||p.remoteOriginId===remote.originId),'origin_mismatch');
	if(p.role==='connector')requireSync(remote.allow===p.allow,'forbidden');
	p.remoteOriginId=remote.originId;
	const other=p.role==='host'?'connector':'host';
	const byId=new Map(p.shares.map(s=>[s.offerId,s]));
	for(const {offerId,reason} of remote.closed) {
		const s=byId.get(offerId);if(s)end(s,reason);
	}
	const active=new Map<string,Share>();
	for(const s of p.shares) {
		await reconcile(s);if(live(s))active.set(s.chatId,s);
	}
	for(const row of remote.offers) {
		requireSync(permits(p.allow,other==='host'?'pull':'push'),'forbidden');
		const prior=byId.get(row.offerId);
		if(prior) {
			if(live(prior))requireSync(prior.source===other&&prior.chatId===row.chatId&&prior.identity===row.identity&&prior.title===row.title);
			continue;
		}
		const s:Share={...row,source:other,state:'offered',present:false};
		const competing=active.get(s.chatId);
		if(competing) {
			requireSync(competing.source!==other&&competing.state==='offered','selection_stale');
			end(s,'conflict');end(competing,'conflict');
		} else await reconcile(s);
		p.shares.push(s);byId.set(s.offerId,s);
	}
	for(const offerId of remote.accepted) {
		const s=byId.get(offerId);requireSync(s);
		if(!live(s))continue;
		requireSync(s.source===p.role,'forbidden');s.state='accepted';
	}
	for(const {offerId,received} of remote.acks) {
		const s=byId.get(offerId);requireSync(s);
		if(!live(s))continue;
		requireSync(s.state==='accepted');promote(s,received);
	}
	acceptIncoming(p);
}
