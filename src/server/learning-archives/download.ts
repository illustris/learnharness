import {randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {stat} from 'node:fs/promises';
import {Readable} from 'node:stream';
import {installOrigin,readOrigin} from './origin.ts';
import {heavy} from '../../store/learning-archives/capacity.ts';
import {object} from '../../store/learning-archives/json.ts';
import {ArchiveError,privatePath} from '../../store/learning-archives/records.ts';
import {writeArchive} from './codec.ts';
import {prepareExport} from './export.ts';
import {historyPolicy} from './history.ts';
import {archiveResponse,jsonBody} from './http.ts';
import {discard,lookup,operation,register,transfers,type Download} from './operations.ts';
import {choice,selection} from './selection.ts';
import {captureWorkspace} from './workspace.ts';

export function exportPreview(request:Request) {
	return archiveResponse(request,async()=>{
		const chosen=selection(await jsonBody(request));
		const op:Download=operation();op.busy=true;
		await register(op);
		try {
			return await op.space.run(()=>heavy(async()=>{
				const inventory=await captureWorkspace(op.dir,chosen);
				const {snapshot,report}=await prepareExport(inventory,chosen,op.dir,historyPolicy.portable);
				op.snapshot=snapshot;
				return Response.json({exportId:op.id,...report});
			}));
		} catch(e) {await discard(op);throw e;}
		finally {op.busy=false;}
	});
}
export function exportDownload(request:Request) {
	return archiveResponse(request,async()=>{
		const data=await jsonBody(request);
		choice(object(data)&&Object.keys(data).length===1&&typeof data.exportId==='string');
		const op=lookup(transfers.downloads,data.exportId);
		if(op.busy||!op.snapshot)throw new ArchiveError(409,'workspace_busy','Download already running.');
		op.busy=true;
		const snapshot=op.snapshot,file=privatePath(op.dir,'download');
		try {
			await op.space.run(()=>heavy(async()=>{
				const previous=await readOrigin(),originId=previous??randomUUID();
				snapshot.manifest.originId=originId;
				await writeArchive(snapshot,file,request.signal);
				if(!previous)await installOrigin(originId);
			}));
			const size=(await stat(file)).size;
			const stream=createReadStream(file,{signal:request.signal});
			stream.once('close',()=>void discard(op).catch(()=>{}));
			return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>,{headers:{'Content-Type':'application/zip','Content-Length':String(size),'Content-Disposition':'attachment; filename="learnharness.lharchive"'}});
		} catch(e) {await discard(op);throw e;}
	});
}
