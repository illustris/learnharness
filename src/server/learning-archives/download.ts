import {randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {stat} from 'node:fs/promises';
import {Readable} from 'node:stream';
import {withArchiveCut} from '../../core/workspace-use.ts';
import {writeFileAtomicSync} from '../../store/atomic-write.ts';
import {heavy} from '../../store/learning-archives/capacity.ts';
import {readLive} from '../../store/learning-archives/inventory.ts';
import {object,strictJson} from '../../store/learning-archives/json.ts';
import {resolveTarget} from '../../store/learning-archives/paths.ts';
import {ArchiveError,privatePath,utf8,uuid,valid} from '../../store/learning-archives/records.ts';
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
async function readOrigin() {
	const bytes=await readLive({kind:'origin',id:''});
	if(!bytes)return;
	const record=strictJson(utf8(bytes));
	valid(object(record)&&typeof record.originId==='string'&&uuid.test(record.originId));
	return record.originId;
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
				if(!previous)await withArchiveCut(async()=>{
					valid(!await readOrigin());
					writeFileAtomicSync(await resolveTarget({kind:'origin',id:''}),JSON.stringify({originId}),{mode:0o600});
				});
			}));
			const size=(await stat(file)).size;
			const stream=createReadStream(file,{signal:request.signal});
			stream.once('close',()=>void discard(op).catch(()=>{}));
			return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>,{headers:{'Content-Type':'application/zip','Content-Length':String(size),'Content-Disposition':'attachment; filename="learnharness.lharchive"'}});
		} catch(e) {await discard(op);throw e;}
	});
}
