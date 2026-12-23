import type {SyncStatus} from '../../core/session-sync.ts';
import {object} from '../../store/learning-archives/json.ts';
import {isAutoAccept,isDirection,permits} from '../../store/session-sync.ts';
import {apiRequestRefusal} from '../desktop-access.ts';
import {hostedConfig} from '../hosted-config.ts';
import {jsonBody} from '../learning-archives/http.ts';
import {failure,needsPairing,requireSync} from './errors.ts';
import {syncResponse} from './http.ts';
import {fields,id} from './protocol.ts';
import {connect,running,runPeerSync} from './runner.ts';
import {accept,connector,issue,loadOwner,offer,peers,remove,setAutoAccept,setAutoOffer,stop,update} from './state.ts';

async function action(request:Request):Promise<Pick<SyncStatus,'token'|'result'>> {
	requireSync(request.headers.get('content-type')?.split(';')[0]==='application/json');
	const input=await jsonBody(request);requireSync(object(input));
	const {op,peerId,offerId,automatic,direction}=input;
	if(op==='issue') {
		fields(input,'op','name','allow');
		requireSync(typeof input.name==='string'&&isDirection(input.allow));
		return {token:await issue(input.name,input.allow)};
	}
	if(op==='connect') {
		fields(input,'op','name','origin','token');
		requireSync(typeof input.name==='string'&&typeof input.origin==='string'&&typeof input.token==='string');
		await connect(input.name,input.origin,input.token,request.signal);return {};
	}
	requireSync(id(peerId));
	switch(op) {
		case 'automatic':
			fields(input,'op','peerId','automatic');requireSync(automatic==='off'||isDirection(automatic));
			await update(list=>{
				const p=connector(list,peerId);
				requireSync(automatic==='off'||permits(p.allow,automatic)&&!needsPairing(p.lastError),'forbidden');
				p.automatic=automatic;
			});break;
		case 'run':
			fields(input,'op','peerId','direction');requireSync(isDirection(direction));
			return {result:await runPeerSync(peerId,direction,request.signal)};
		case 'remove':
			fields(input,'op','peerId');await remove(peerId);break;
		case 'autoAccept':
			fields(input,'op','peerId','autoAccept');requireSync(isAutoAccept(input.autoAccept));
			await setAutoAccept(peerId,input.autoAccept);break;
		case 'autoOffer':
			fields(input,'op','peerId','enabled');requireSync(typeof input.enabled==='boolean');
			await setAutoOffer(peerId,input.enabled);break;
		case 'offer':
			fields(input,'op','peerId','chatIds');requireSync(Array.isArray(input.chatIds));
			await offer(peerId,input.chatIds);break;
		case 'accept':
			fields(input,'op','peerId','offerId','present');requireSync(id(offerId)&&typeof input.present==='boolean');
			await accept(peerId,offerId,input.present);break;
		case 'stop':
			fields(input,'op','peerId','offerId');requireSync(id(offerId));await stop(peerId,offerId);break;
		default:throw failure('invalid_body');
	}
	return {};
}

export function sessionSyncPeers(request:Request) {
	return syncResponse(async()=>{
		requireSync(!apiRequestRefusal(request),'forbidden');
		requireSync(!new URL(request.url).search&&(request.method==='GET'||request.method==='POST'));
		if(request.method==='GET')await loadOwner();
		const extra=request.method==='POST'?await action(request):{};
		const status:SyncStatus={canHost:!!hostedConfig(),...extra,peers:(await peers()).map(p=>({
			id:p.id,name:p.name,role:p.role,allow:p.allow,running:running(p.id),
			autoOffer:p.autoOffer??false,autoAccept:p.autoAccept??'off',
			...(p.role==='connector'&&{origin:p.origin,automatic:p.automatic}),
			lastRunAt:p.lastRunAt,lastError:p.lastError,lastResult:p.lastResult,
			shares:p.shares.map(({offerId,chatId,title,source,state,present,lastError})=>({offerId,chatId,title,source,state,present,lastError})),
		}))};
		return Response.json(status);
	});
}
