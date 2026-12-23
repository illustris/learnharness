import {readdir,open} from 'node:fs/promises';
import {constants} from 'node:fs';
import {promptsOverrideDir,themesDir} from '../../../config.ts';
import {isValidSegmentPath} from '../../core/prompt-segments.ts';
import type {ArchiveKey,ArchiveKind} from '../../core/learning-archives.ts';
import {inspect,resolveTarget,root,type LocalKey} from './paths.ts';
import {object,strictJson} from './json.ts';
import {bound,digest,entries,limits,MiB,privatePath,stage,utf8,valid,type StagedRecord} from './records.ts';

export interface Inventory {records:StagedRecord[]; receipts?:string; hash:string}
export async function readLive(key:LocalKey,maximum:number=limits.record) {
	return readPrivateFile(await resolveTarget(key),maximum);
}
export async function readPrivateFile(file:string,maximum:number,ownerOnly=false) {
	const stat=await inspect(file);
	if(!stat) return;
	bound(stat.size,maximum);
	const handle=await open(file,constants.O_RDONLY | (constants.O_NOFOLLOW??0));
	try {
		const actual=await handle.stat();
		valid(actual.isFile() && actual.nlink===1 && actual.ino===stat.ino && actual.size===stat.size);
		if(ownerOnly&&process.platform!=='win32')valid((actual.mode&0o077)===0);
		const bytes=Buffer.alloc(stat.size);
		let offset=0;
		while(offset<bytes.length) {
			const {bytesRead}=await handle.read(bytes,offset,bytes.length-offset);
			valid(bytesRead); offset+=bytesRead;
		}
		valid((await handle.stat()).size===stat.size);
		return bytes;
	} finally {await handle.close();}
}
async function names(dir:string) {
	if(!await inspect(dir,true)) return [];
	const names=(await readdir(dir)).sort();
	valid(new Set(names.map(n=>n.toLowerCase())).size===names.length,'Case collision in workspace.');
	return names;
}
export async function* recordIds(kind:'chat'|'job'|'theme') {
	const dir=kind==='theme'?themesDir():privatePath(root(),kind+'s');
	for(const name of await names(dir)) {
		if(!/\.json$/i.test(name))continue;
		valid(name.endsWith('.json'));
		yield name.slice(0,-5);
	}
}
export async function captureInventory(dir:string,workspace=true,selected?:Set<string>):Promise<Inventory> {
	const records:StagedRecord[]=[];
	const keys:ArchiveKey[]=[];
	const singletons:ArchiveKind[]=['nodes','chains','sessions','coverage','sources','organization','positions','graph-format'];
	if(workspace) singletons.push('settings','render','drawing-pad','rich-code-blocks','flashcards');
	for(const kind of singletons) keys.push({kind,id:''});
	for(const kind of ['chat','job','theme'] as const) {
		if(kind==='theme'&&!workspace) continue;
		for await(const id of recordIds(kind)) {
			if(kind==='chat' && selected && !selected.has(id)) continue;
			keys.push({kind,id});
		}
	}
	if(workspace) for(const section of ['','teacher','prober','practice','shared']) {
		for(const name of await names(privatePath(promptsOverrideDir(),section))) {
			const id=section?`${section}/${name}`:name;
			if(isValidSegmentPath(id)) keys.push({kind:'prompt',id});
		}
	}
	let total=0;
	for(const key of keys) {
		const data=await readLive(key,key.kind==='prompt'?MiB:key.kind==='flashcard-source'?2*MiB:limits.record);
		if(!data) {valid(!key.id,'Missing owned workspace record.');continue;}
		if(key.kind==='job' && selected) {
			const job=strictJson(utf8(data));valid(object(job)&&typeof job.chatId==='string');
			if(!selected.has(job.chatId)) continue;
		}
		bound(total+=data.length,limits.expanded);
		bound(records.length+1,limits.count,'records');
		records.push(await stage(dir,key.kind,key.id,data));
		if(key.kind==='flashcards') {
			const state=strictJson(utf8(data));valid(object(state));
			if(state.fileSources!==undefined) {
				valid(object(state.fileSources));
				for(const [id,source] of Object.entries(state.fileSources)) {
					valid(object(source)&&source.id===id);
					keys.push({kind:'flashcard-source',id});
				}
			}
		}
	}
	const receiptBytes=await readLive({kind:'receipts',id:''});
	const receipts=receiptBytes&&utf8(receiptBytes);
	return {records,receipts,hash:digest(JSON.stringify([entries(records),receipts]))};
}
