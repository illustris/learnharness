import {open} from 'node:fs/promises';
import {charge} from '../../store/learning-archives/records.ts';
import {object} from '../../store/learning-archives/json.ts';
import {owner} from '../../store/learning-archives/paths.ts';
import {ArchiveError,bound,limits,privatePath} from '../../store/learning-archives/records.ts';
import {archiveResponse,bodyBytes,chunkSize,jsonBody,type BodySource} from './http.ts';
import {discard,lookup,operation,register,transfers,writing,type Upload} from './operations.ts';
import {choice} from './selection.ts';

export function startUpload(request:Request) {
	return archiveResponse(request,async()=>{
		const data=await jsonBody(request);
		choice(object(data)&&Object.keys(data).length===1&&typeof data.size==='number'&&Number.isSafeInteger(data.size)&&data.size>0);
		const {size}=data;bound(size,limits.zip);
		for(const other of transfers.uploads.values()) if(other.owner===owner()) {
			if(other.expires<=Date.now()&&!other.busy){await discard(other);continue;}
			throw new ArchiveError(409,'upload_active','Cancel the active upload before starting another.',{uploadId:other.id,nextOffset:other.offset});
		}
		const op=operation();
		const upload:Upload={...op,size,offset:0,file:privatePath(op.dir,'upload'),cancelled:false,committing:false};
		await register(upload);
		try {await op.space.run(async()=>charge(size));}
		catch(e) {await discard(upload);throw e;}
		return Response.json({uploadId:op.id,chunkSize});
	});
}
export function accessUpload(request:Request,id:string) {
	return archiveResponse(request,async()=>{
		const op=lookup(transfers.uploads,id);
		if(request.method==='GET')return Response.json({nextOffset:op.offset});
		if(request.method==='DELETE') {
			if(op.committing)throw new ArchiveError(409,'workspace_busy','Already committing.');
			op.cancelled=true;
			if(!op.busy)await discard(op);
			return Response.json({cancelled:true});
		}
		return writing(op,async()=>{
			const offset=new URL(request.url).searchParams.get('offset');
			choice(offset!==null && /^(0|[1-9]\d*)$/.test(offset) && request.headers.get('content-type')==='application/octet-stream');
			return Response.json({nextOffset:await appendUploadChunk(request,op,Number(offset))});
		});
	});
}

export async function appendUploadChunk(request:BodySource,op:Upload,offset:number):Promise<number> {
	if(offset!==op.offset||op.offset===op.size)throw new ArchiveError(409,'upload_offset','Resume from the expected byte offset.',{nextOffset:op.offset,expectedOffset:op.offset});
	const size=Math.min(chunkSize,op.size-op.offset);
	const bytes=await bodyBytes(request,size);
	choice(bytes.length===size&&!op.cancelled);
	const fd=await open(op.file,op.offset?'r+':'w',0o600);
	try {
		await fd.truncate(op.offset);
		let written=0;
		while(written<size) {
			const n=await fd.write(bytes,written,size-written,op.offset+written);
			if(!n.bytesWritten)throw new ArchiveError(507,'storage_full','Insufficient upload space.');
			written+=n.bytesWritten;
		}
		op.offset+=written;
	} finally {await fd.close();}
	return op.offset;
}
