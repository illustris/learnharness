import {createHash,randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {rm} from 'node:fs/promises';
import {getGraph} from '../../core/graph.ts';
import {archiveCanonical} from '../../core/learning-archives.ts';
import {withWorkspaceUse} from '../../core/workspace-use.ts';
import {heavy,reserveSpace} from '../../store/learning-archives/capacity.ts';
import {readGraph} from '../../store/learning-archives/graph.ts';
import {readSuccess} from '../../store/learning-archives/journal.ts';
import {object} from '../../store/learning-archives/json.ts';
import {ensureDirectory,owner} from '../../store/learning-archives/paths.ts';
import {ArchiveError,digest,privatePath} from '../../store/learning-archives/records.ts';
import {readArchive} from './codec.ts';
import {historyPolicy} from './history.ts';
import {archiveResponse,jsonBody} from './http.ts';
import {notifyImport} from './notify.ts';
import {discard,discardPreview,lookup,transfers,writing,type Upload} from './operations.ts';
import {importOptions} from './options.ts';
import {planImport} from './planner.ts';
import {choice} from './selection.ts';
import {archiveAuditor,suggestLinks} from './suggest.ts';
import {captureWorkspace,commitPlan} from './workspace.ts';

export async function archiveHash(file:string) {
	const hash=createHash('sha256');
	for await(const bytes of createReadStream(file))hash.update(bytes);
	return hash.digest('hex');
}
function previewOf(op:Upload,id:string) {
	if(!op.preview||op.preview.plan.review.previewId!==id)throw new ArchiveError(404,'not_found','Preview expired or replaced.');
	return op.preview;
}
export function reviewUpload(request:Request,id:string) {
	return archiveResponse(request,async()=>{
		const op=lookup(transfers.uploads,id);
		if(request.method==='GET') {
			const query=new URL(request.url).searchParams;
			const section=query.get('section'),page=query.get('page');
			choice((section==='sessions'||section==='nodes') && page!==null && /^\d+$/.test(page)&&Number.isSafeInteger(Number(page)));
			const data=previewOf(op,query.get('previewId')??'').plan.review[section];
			const offset=Number(page)*100;
			return Response.json({rows:data.slice(offset,offset+100),hasMore:offset+100<data.length});
		}
		return writing(op,async()=>{
			await discardPreview(op);
			choice(op.offset===op.size);
			const options=importOptions(await jsonBody(request));
			const optionsHash=digest(archiveCanonical(options));
			const dir=await ensureDirectory(privatePath(op.dir,randomUUID())),space=reserveSpace();
			try {
				return await space.run(()=>heavy(async()=>{
					const hash=await archiveHash(op.file);
					const source=await readArchive(op.file,dir,request.signal);
					const inventory=await captureWorkspace(dir);
					const plan=await planImport(source,inventory,options,dir,historyPolicy);
					const dest=await readGraph(inventory.records);
					const destinations=getGraph({readNodes:()=>dest.nodes,readChains:()=>dest.chains}).nodes;
					choice(!op.cancelled);
					const {review}=plan;review.auditor=archiveAuditor();
					op.preview={plan:{...plan,owner:owner(),uploadId:id,archiveHash:hash,optionsHash},dir,space,optionsHash,destinations};
					return Response.json({...review,sessions:review.sessions.slice(0,100),nodes:review.nodes.slice(0,100)});
				}));
			} catch(e) {await rm(dir,{recursive:true,force:true});space.release();throw e;}
		});
	});
}
export function applyUpload(request:Request,id:string) {
	return archiveResponse(request,async()=>{
		const data=await jsonBody(request);
		choice(object(data)&&Object.keys(data).length===1&&typeof data.previewId==='string');
		const previewId=data.previewId;
		const prior=await readSuccess(previewId,id);
		if(prior)return Response.json(prior);
		const op=lookup(transfers.uploads,id);
		return writing(op,()=>heavy(async()=>{
			const {plan,optionsHash,dir}=previewOf(op,previewId);
			choice(plan.review.canApply);
			const hash=await archiveHash(op.file);
			choice(!op.cancelled);
			op.committing=true;
			const space=reserveSpace();
			try {
				const result=await space.run(()=>commitPlan(plan,dir,hash,optionsHash));
				if(plan.changes.length)notifyImport(plan);
				op.cancelled=true;
				return Response.json(result);
			} finally {space.release();op.committing=false;}
		}));
	});
}
export function suggestUpload(request:Request,id:string) {
	return archiveResponse(request,async()=>{
		const data=await jsonBody(request);
		choice(object(data)&&Object.keys(data).length===2 && typeof data.previewId==='string'&&typeof data.page==='number'&&Number.isSafeInteger(data.page)&&data.page>=0);
		const {page,previewId}=data;
		const op=lookup(transfers.uploads,id);
		return writing(op,()=>withWorkspaceUse(async()=>{
			const {plan,destinations}=previewOf(op,previewId);
			return Response.json(await suggestLinks(plan.review,destinations,page,request.signal));
		}));
	});
}
