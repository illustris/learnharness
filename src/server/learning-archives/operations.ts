import {randomUUID} from 'node:crypto';
import {rm} from 'node:fs/promises';
import type {GraphNode} from '../../core/contracts/graph.ts';
import {reserveSpace,type Space} from '../../store/learning-archives/capacity.ts';
import {archiveDir,ensureDirectory,owner} from '../../store/learning-archives/paths.ts';
import {ArchiveError,privatePath,type PortableSnapshot} from '../../store/learning-archives/records.ts';
import type {BoundPlan} from './workspace.ts';

interface Operation {id:string;owner:string;dir:string;space:Space;expires:number;busy:boolean}
export interface Upload extends Operation {
	size:number;offset:number;file:string;cancelled:boolean;committing:boolean;
	preview?:{plan:BoundPlan;destinations:GraphNode[];dir:string;space:Space;optionsHash:string};
}
export interface Download extends Operation {snapshot?:PortableSnapshot}
interface Transfers {uploads:Map<string,Upload>;downloads:Map<string,Download>}
const global=globalThis as typeof globalThis & {__lhTransfers?:Transfers};
export const transfers:Transfers=global.__lhTransfers??={uploads:new Map(),downloads:new Map()};
const ttl=30*60*1000;
export async function discardPreview(upload:Upload) {
	const saved=upload.preview;
	delete upload.preview;
	if(saved) {
		await rm(saved.dir,{recursive:true,force:true});saved.space.release();
	}
}
export async function discard(op:Upload|Download) {
	transfers.uploads.delete(op.id);transfers.downloads.delete(op.id);
	if('size' in op)await discardPreview(op);
	await rm(op.dir,{recursive:true,force:true});op.space.release();
}
export function touch(op:Operation) {
	op.expires=Date.now()+ttl;
}
function schedule(op:Upload|Download) {
	const timer=setTimeout(()=>{
		if(!transfers.uploads.has(op.id)&&!transfers.downloads.has(op.id))return;
		if(op.busy||op.expires>Date.now())schedule(op);
		else void discard(op).catch(()=>{});
	},Math.max(1000,op.expires-Date.now()));
	timer.unref();
}
export function lookup<T extends Operation>(map:Map<string,T>,id:string):T {
	const op=map.get(id);
	if(!op || op.owner!==owner() || (op.expires<=Date.now()&&!op.busy))throw new ArchiveError(404,'not_found','Transfer not found or expired.');
	touch(op);return op;
}
export function operation() {
	const id=randomUUID();
	return {id,owner:owner(),dir:privatePath(archiveDir(),'staging',id),space:reserveSpace(),expires:Date.now()+ttl,busy:false};
}
export async function register(op:Upload|Download) {
	if('size' in op)transfers.uploads.set(op.id,op);else transfers.downloads.set(op.id,op);
	try {await ensureDirectory(op.dir);schedule(op);}
	catch(e) {transfers.uploads.delete(op.id);transfers.downloads.delete(op.id);op.space.release();throw e;}
}
export async function writing<T>(op:Upload,fn:()=>Promise<T>) {
	if(op.busy)throw new ArchiveError(409,'workspace_busy','Another operation is using this upload.');
	op.busy=true;
	try {return await fn();}
	finally {op.busy=false;touch(op);if(op.cancelled)await discard(op);}
}
