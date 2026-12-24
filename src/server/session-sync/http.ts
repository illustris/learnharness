import {createReadStream} from 'node:fs';
import {Readable} from 'node:stream';
import {runAs} from '../../core/user-context.ts';
import {withWorkspaceUse} from '../../core/workspace-use.ts';
import {object} from '../../store/learning-archives/json.ts';
import {owner} from '../../store/learning-archives/paths.ts';
import {bound,limits} from '../../store/learning-archives/records.ts';
import {hashPattern,permits} from '../../store/session-sync.ts';
import {apiRequestRefusal} from '../desktop-access.ts';
import {hostedConfig} from '../hosted-config.ts';
import {jsonBody} from '../learning-archives/http.ts';
import {discard,writing,type Upload} from '../learning-archives/operations.ts';
import {ensureRecovered} from '../learning-archives/recovery.ts';
import {appendUploadChunk} from '../learning-archives/uploads.ts';
import {checkTransfer,freeze,receive,stageUpload,type Transfer} from './archive.ts';
import {failure,requireSync,safeFailure} from './errors.ts';
import {decimal,exchangeBody,fields,id,merge,watchBody,type WatchRequest} from './protocol.ts';
import {activity,authorize,checkGrant,current,envelope,grantFor,localOrigin,locked,queueAutomaticOffers,update} from './state.ts';
import {waitForChange} from './watch.ts';

export async function syncResponse(fn:()=>Promise<Response>) {
	let response:Response;
	try {response=await fn();}
	catch(e) {
		const error=safeFailure(e);
		response=Response.json({code:error.code,error:error.message,...error.detail},{status:error.status});
	}
	response.headers.set('Cache-Control','no-store');response.headers.set('X-Content-Type-Options','nosniff');
	return response;
}

interface Pending {
	op:Upload;offerId:string;originId:string;deliveryId:string;revision:string;
	work:{signal:AbortSignal;release:()=>boolean};timer?:NodeJS.Timeout;
}
interface Uploads {pending:Map<string,Pending>;starting:Set<string>}
const shared=process as typeof process & {__lhSyncUploads?:Uploads};
const uploads:Uploads=shared.__lhSyncUploads??={pending:new Map(),starting:new Set()};
async function cleanup(key:string,item:Pending) {
	if(uploads.pending.get(key)!==item)return;
	uploads.pending.delete(key);clearTimeout(item.timer);item.work.release();
	await discard(item.op);
}
async function push(request:Request,peerId:string,token:string) {
	const h=request.headers,originId=h.get('x-lh-origin'),offerId=h.get('x-lh-offer'),deliveryId=h.get('x-lh-delivery'),revision=h.get('x-lh-revision');
	requireSync(h.get('x-lh-sync')==='1'&&id(originId)&&id(offerId)&&id(deliveryId)&&revision&&hashPattern.test(revision));
	const ref={peerId,originId,offerId,token};
	const {s}=await checkTransfer(ref,false);
	const size=decimal(h.get('x-lh-size')),offset=decimal(h.get('x-lh-offset'));
	requireSync(size>0);bound(size,limits.zip);
	if(s.received===deliveryId)return Response.json({nextOffset:size,received:deliveryId});
	const key=owner()+':'+peerId;
	let item=uploads.pending.get(key);
	if(uploads.starting.has(key))throw failure('upload_offset',0);
	if(item&&(item.offerId!==offerId||item.deliveryId!==deliveryId)) {
		if(offset||item.op.busy)throw failure('upload_offset',0);
		// Detach synchronously; dispose only this grant's abandoned delivery.
		void cleanup(key,item).catch(()=>{});item=undefined;
	}
	if(!item) {
		if(offset)throw failure('upload_offset',0);
		uploads.starting.add(key);
		const work=activity(peerId,s);
		try {
			const op=await stageUpload(size);
			item={op,work,offerId,originId,deliveryId,revision};
			uploads.pending.set(key,item);
			const pending=item;
			work.signal.addEventListener('abort',()=>{
				if(!op.busy)void cleanup(key,pending).catch(()=>{});
			},{once:true});
		} catch(e) {work.release();throw e;}
		finally {uploads.starting.delete(key);}
	}
	const {op,work}=item;
	if(op.busy||offset!==op.offset||op.size!==size||item.revision!==revision||item.originId!==originId)throw failure('upload_offset',op.offset);
	clearTimeout(item.timer);
	const signal=AbortSignal.any([work.signal,request.signal]);
	try {
		const response=await writing(op,async()=>{
			signal.throwIfAborted();
			// Next proxies route requests, so new Request(request) throws.
			const nextOffset=await appendUploadChunk({body:request.body,headers:request.headers,signal},op,offset);
			signal.throwIfAborted();
			if(nextOffset!==size)return Response.json({nextOffset});
			await receive(ref,op,deliveryId,revision,signal);
			return Response.json({nextOffset,received:deliveryId});
		});
		if(op.offset===size||signal.aborted)await cleanup(key,item);
		else {
			const pending=item;
			item.timer=setTimeout(()=>void cleanup(key,pending).catch(()=>{}),30*60*1000).unref();
		}
		return response;
	} catch(e) {await cleanup(key,item);throw e;}
}
async function pull(ref:Transfer,request:Request) {
	const frozen=await freeze(ref,request.signal);
	if(!frozen)return new Response(null,{status:204});
	const signal=AbortSignal.any([frozen.signal,AbortSignal.timeout(30*60*1000)]);
	const stream=createReadStream(frozen.file,{signal});
	stream.once('close',()=>void frozen.dispose().catch(()=>{}));
	// Next strips Content-Length from route responses, so send the size separately, as push does.
	return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>,{headers:{
		'Content-Type':'application/zip','X-LH-Size':String(frozen.size),'X-LH-Delivery':frozen.deliveryId,'X-LH-Revision':frozen.revision,
	}});
}
async function watch(body:WatchRequest,peerId:string,token:string,signal:AbortSignal) {
	const key=owner();
	async function authorized() {
		const peer=(await current()).find(p=>p.id===peerId);
		const originId=await localOrigin();
		checkGrant(peer,token);
		requireSync('user:'+grantFor(token)?.tag===key&&owner()===key,'unauthorized');
		requireSync(peer.remoteOriginId===body.originId&&originId!==body.originId,'origin_mismatch');
		return {peer,originId};
	}
	// Register under the writer, but release both writer and lease before sleeping.
	const {pending,originId}=await locked(()=>withWorkspaceUse(async()=>{
		const {originId}=await authorized();
		return {pending:waitForChange(key,peerId,body.cursor,signal),originId};
	}));
	const snapshot=await pending;
	if(signal.aborted)return new Response(null,{status:204});
	return locked(()=>withWorkspaceUse(async()=>{
		const now=await authorized();
		requireSync(originId===now.originId,'origin_mismatch');
		if(!snapshot||signal.aborted)return new Response(null,{status:204});
		let {offerIds}=snapshot;
		if(offerIds?.length) {
			const wanted=new Set(offerIds);
			offerIds=[];
			if(permits(now.peer.allow,'pull'))for(const s of now.peer.shares) {
				if(s.state==='accepted'&&s.present&&wanted.has(s.offerId))offerIds.push(s.offerId);
			}
		}
		return Response.json({v:1,op:'watch',originId,cursor:snapshot.cursor,offerIds});
	}));
}
export function sessionSyncExchange(request:Request):Promise<Response> {
	return syncResponse(async()=>{
		const url=new URL(request.url);
		requireSync(hostedConfig()&&request.method==='POST'&&url.pathname==='/api/session-sync'&&!url.search&&!url.hash,'not_found');
		requireSync(!apiRequestRefusal(request),'forbidden');
		const token=/^Bearer (lhs1_[A-Za-z0-9_-]{43})$/.exec(request.headers.get('authorization')??'')?.[1];
		const grant=token&&grantFor(token);requireSync(token&&grant,'unauthorized');
		const {peerId,tag}=grant;
		return runAs({sub:tag},async()=>{
			await authorize(token,peerId);
			await ensureRecovered();
			const type=request.headers.get('content-type');
			if(type==='application/octet-stream')return push(request,peerId,token);
			requireSync(type==='application/json');
			const body=await jsonBody(request);
			if(object(body)&&body.op==='watch') {
				watchBody(body);
				return watch(body,peerId,token,request.signal);
			}
			if(object(body)&&body.op==='pull') {
				fields(body,'v','op','offerId','originId');
				requireSync(body.v===1&&id(body.offerId)&&id(body.originId));
				return pull({peerId,token,offerId:body.offerId,originId:body.originId},request);
			}
			exchangeBody(body);
			return update(async list=>{
				const p=list.find(p=>p.id===peerId);checkGrant(p,token);
				const originId=await localOrigin();
				await merge(p,body,originId);
				// Incoming invitations take precedence over automatic offers.
				await queueAutomaticOffers(p);
				return Response.json(envelope(p,originId));
			});
		});
	});
}
