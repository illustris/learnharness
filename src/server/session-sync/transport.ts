import {createWriteStream} from 'node:fs';
import {open} from 'node:fs/promises';
import {isIP} from 'node:net';
import {pipeline} from 'node:stream/promises';
import {isPublicAddress,safeFetch} from '../../agent/tools/safe-fetch.ts';
import {object} from '../../store/learning-archives/json.ts';
import {bound,limits,valid} from '../../store/learning-archives/records.ts';
import {hashPattern,type Connector} from '../../store/session-sync.ts';
import {chunkSize,jsonBody} from '../learning-archives/http.ts';
import {discard} from '../learning-archives/operations.ts';
import {acknowledge,checkTransfer,freeze,receive,stageUpload,type Transfer} from './archive.ts';
import {failure,requireSync} from './errors.ts';
import {decimal,exchangeBody,fields,id,watchReply,type WatchReply,type WatchRequest} from './protocol.ts';
import {activity,localOrigin} from './state.ts';

export function publicOrigin(input:string) {
	requireSync(typeof input==='string'&&/^https:\/\/[^/?#@\\\s]+\/?$/i.test(input)&&URL.canParse(input));
	const url=new URL(input),host=url.hostname.replace(/^\[|\]$/g,'').replace(/\.$/,'');
	requireSync(url.protocol==='https:'&&url.pathname==='/'&&!url.username&&!url.password&&!url.search&&!url.hash);
	requireSync(!/(^|\.)localhost$/i.test(host)&&(!isIP(host)||isPublicAddress(host)),'forbidden');
	return url.origin;
}
const remoteCodes=['archive_limit','invalid_archive','origin_mismatch','session_conflict','sync_busy','workspace_busy','preview_stale',
	'archive_capacity','archive_recovery_required','storage_full','upload_offset','not_found','forbidden','invalid_body'] as const;
async function responseJson(response:Response) {
	try {
		requireSync(response.headers.get('content-type')==='application/json','peer_unavailable');
		return await jsonBody(response);
	} finally {if(!response.bodyUsed)await response.body?.cancel();}
}
async function post(peer:Pick<Connector,'origin'|'token'>,body:BodyInit,signal:AbortSignal,
	headers:Record<string,string>={'content-type':'application/json'},watch=false) {
	const url=new URL('/api/session-sync',publicOrigin(peer.origin));
	const timeout=AbortSignal.any([signal,AbortSignal.timeout(60_000)]);
	timeout.throwIfAborted();
	const response=await safeFetch(url.href,{method:'POST',headers:{...headers,Authorization:'Bearer '+peer.token},body,
		signal:timeout,redirect:'error',credentials:'omit',cache:'no-store'}).catch(()=>{throw failure('peer_unavailable');});
	if(response.status===200||response.status===204||watch&&response.status===400)return response;
	try {
		if(response.status===401)throw failure('peer_unauthorized');
		if(response.status===403)throw failure('forbidden');
		let error:unknown;
		try {
			error=await responseJson(response);
			requireSync(object(error),'peer_unavailable');
			fields(error,'code','error',...(error.code==='upload_offset'?['nextOffset']:[]));
		} catch(e) {if(!watch)throw e;throw failure('peer_unavailable');}
		const remote=error.code,code=remoteCodes.find(c=>c===remote);
		if(code&&typeof error.error==='string'&&(failure(code).status===response.status||code==='workspace_busy'&&response.status===423))throw failure(code);
		throw failure('peer_unavailable');
	} finally {if(!response.bodyUsed)await response.body?.cancel();}
}
export async function sendExchange(peer:Pick<Connector,'origin'|'token'>,data:unknown,signal:AbortSignal) {
	const response=await post(peer,JSON.stringify(data),signal);
	const value=await responseJson(response);exchangeBody(value,true);
	return value;
}
export async function watchPeer(peer:Pick<Connector,'origin'|'token'|'remoteOriginId'>,originId:string,cursor:string|null,
	signal:AbortSignal):Promise<WatchReply|undefined|'unsupported'> {
	const body:WatchRequest={v:1,op:'watch',originId,cursor};
	const response=await post(peer,JSON.stringify(body),signal,undefined,true);
	if(response.status===204) {
		requireSync(cursor!==null,'peer_unavailable');
		return;
	}
	let value:unknown;
	try {
		value=await responseJson(response);
		// Only an explicit legacy refusal counts, not invalid_body from our own JSON parser.
		if(response.status===400) {
			fields(value,'code','error');
			requireSync(value.code==='invalid_body'&&typeof value.error==='string');
			return 'unsupported';
		}
		watchReply(value);
	} catch {throw failure('peer_unavailable');}
	requireSync(value.originId===peer.remoteOriginId,'origin_mismatch');
	requireSync(value.cursor!==cursor,'peer_unavailable');
	return value;
}
export async function pull(peer:Connector,ref:Transfer,run:AbortSignal) {
	const {s,originId}=await checkTransfer(ref,false);
	const work=activity(peer.id,s),signal=AbortSignal.any([run,work.signal]);
	let response:Response|undefined;
	try {
		response=await post(peer,JSON.stringify({v:1,op:'pull',originId,offerId:s.offerId}),signal);
		signal.throwIfAborted();
		if(response.status===204)return false;
		const h=response.headers,size=decimal(h.get('content-length')),revision=h.get('x-lh-revision'),delivery=h.get('x-lh-delivery');
		valid(h.get('content-type')==='application/zip'&&size>0&&revision&&hashPattern.test(revision)&&id(delivery)&&response.body);
		bound(size,limits.zip);
		await checkTransfer(ref,false);
		const op=await stageUpload(size);
		try {
			const body=response.body;
			async function* bytes() {
				const reader=body.getReader();
				try {
					for(;;) {
						const {done,value}=await reader.read();if(done)break;
						bound(op.offset+=value.byteLength,size);yield value;
					}
					valid(op.offset===size);
				} finally {await reader.cancel().catch(()=>{});reader.releaseLock();}
			}
			await pipeline(bytes(),createWriteStream(op.file,{flags:'wx',mode:0o600}),{signal});
			await receive(ref,op,delivery,revision,signal);
			return true;
		} finally {await discard(op);}
	} finally {
		work.release();if(response&&!response.bodyUsed)await response.body?.cancel();
	}
}
export async function push(peer:Connector,ref:Transfer,signal:AbortSignal) {
	const originId=await localOrigin(),frozen=await freeze(ref,signal);
	if(!frozen)return false;
	try {
		const {file,size,deliveryId,revision}=frozen;
		const fd=await open(file,'r');
		try {
			const buffer=new Uint8Array(Math.min(chunkSize,size));
			for(let offset=0;offset<size;) {
				const length=Math.min(chunkSize,size-offset);
				let read=0;
				while(read<length) {
					const {bytesRead}=await fd.read(buffer,read,length-read,offset+read);valid(bytesRead);read+=bytesRead;
				}
				await checkTransfer(ref,true);
				const response=await post(peer,buffer.subarray(0,length),frozen.signal,{
					'Content-Type':'application/octet-stream','X-LH-Sync':'1','X-LH-Origin':originId,
					'X-LH-Offer':ref.offerId,'X-LH-Delivery':deliveryId,'X-LH-Revision':revision,
					'X-LH-Size':String(size),'X-LH-Offset':String(offset),
				});
				const reply=await responseJson(response);frozen.signal.throwIfAborted();
				offset+=length;
				fields(reply,'nextOffset',...(offset===size?['received']:[]));
				requireSync(reply.nextOffset===offset&&(offset<size||reply.received===deliveryId),'peer_unavailable');
			}
		} finally {await fd.close();}
		await acknowledge(ref,deliveryId);return true;
	} finally {await frozen.dispose();}
}
