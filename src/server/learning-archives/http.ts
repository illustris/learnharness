import {WorkspaceError} from '../../core/workspace-use.ts';
import {apiRequestRefusal} from '../desktop-access.ts';
import {ArchiveError,MiB,bound,utf8} from '../../store/learning-archives/records.ts';
import {strictJson,object} from '../../store/learning-archives/json.ts';
import {owner} from '../../store/learning-archives/paths.ts';
import {releaseArchiveHold} from './holds.ts';

export const chunkSize=4*MiB;
export type BodySource=Pick<Request,'body'|'headers'>&{signal?:AbortSignal};
export async function bodyBytes(request:BodySource,maximum=chunkSize) {
	const {signal}=request;
	const length=request.headers.get('content-length');
	if(length!==null) {
		if(!/^\d+$/.test(length))throw new ArchiveError(400,'invalid_body','Invalid content length.');
		bound(Number(length),maximum);
	}
	const reader=request.body?.getReader();
	if(!reader)throw new ArchiveError(400,'invalid_body','Missing request body.');
	const abort=()=>void reader.cancel().catch(()=>{});
	signal?.addEventListener('abort',abort,{once:true});
	let size=0;
	const bytes:Buffer[]=[];
	try {
		signal?.throwIfAborted();
		for(;;) {
			const {value,done}=await reader.read();if(done)break;
			bound(size+=value.byteLength,maximum);
			bytes.push(Buffer.from(value));
		}
	} catch(e) {await reader.cancel().catch(()=>{});throw e;}
	finally {signal?.removeEventListener('abort',abort);reader.releaseLock();}
	signal?.throwIfAborted();
	if(length!==null&&size!==Number(length)) throw new ArchiveError(400,'invalid_body','Incomplete request body.');
	return Buffer.concat(bytes,size);
}
export async function jsonBody(request:Request|Response) {
	try {return strictJson(utf8(await bodyBytes(request)));}
	catch(e) {
		if(e instanceof ArchiveError && e.status===413)throw e;
		throw new ArchiveError(400,'invalid_body','Invalid JSON request.');
	}
}
export async function archiveResponse(request:Request,fn:()=>Promise<Response>) {
	let response:Response;
	try {
		if(apiRequestRefusal(request))throw new ArchiveError(403,'forbidden','A same-origin request is required.');
		owner();response=await fn();
	} catch(e) {
		const error=e instanceof ArchiveError?e:e instanceof WorkspaceError?new ArchiveError(e.status,e.code,e.message):(e as NodeJS.ErrnoException)?.code==='ENOSPC'?
			new ArchiveError(507,'storage_full','Insufficient space for learning data.'):
			new ArchiveError(422,'invalid_archive','Could not safely process this archive or workspace.');
		response=Response.json({code:error.code,error:error.message,...error.detail},{status:error.status});
	}
	response.headers.set('Cache-Control','no-store');response.headers.set('X-Content-Type-Options','nosniff');
	return response;
}
export function resumeRequest(request:Request,id:string) {
	return archiveResponse(request,async()=>{
		const data=await jsonBody(request);
		if(!object(data)||Object.keys(data).length!==1||typeof data.holdId!=='string'||!data.holdId)throw new ArchiveError(400,'invalid_body','A hold ID is required.');
		return releaseArchiveHold(id,data.holdId);
	});
}
