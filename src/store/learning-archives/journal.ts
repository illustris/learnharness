import {constants} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {archiveKinds,type ImportResult} from '../../core/learning-archives.ts';
import {writeFileAtomicSync} from '../atomic-write.ts';
import {readLive} from './inventory.ts';
import {exact,object,strictJson} from './json.ts';
import {archiveDir,ensureDirectory,inspect,owner,resolveTarget,root,type LocalKey} from './paths.ts';
import {ArchiveError,bound,digest,fileId,limits,MiB,privatePath,utf8,uuid,valid,type StagedRecord} from './records.ts';

// One exclusive cut per owner. Paths are never serialized, even for undo.
interface Target {
	key:LocalKey;
	old:string|null;
	next:string;
	missingDirs:number;
}
interface Journal {
	version:1;
	operationId:string;
	owner:string;
	state:'PREPARED'|'COMMITTED';
	targets:Target[];
}
interface Success {
	version:1;
	owner:string;
	operationId:string;
	uploadId?:string;
	expires:number;
	result:ImportResult;
}
const transactions=()=>privatePath(archiveDir(),'transactions');
const lifetime=30*60*1000;
const blocked=()=>new ArchiveError(503,'archive_recovery_required','Workspace import recovery is required.');
const hash=(s:unknown)=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s);
const temporary=(file:string,id:string,index:number)=>privatePath(path.dirname(file),`.lh-${id}-${index}.tmp`);

function parseSuccess(bytes:Buffer,id:string):Success {
	const value=strictJson<Success>(utf8(bytes));
	exact(value,['version','owner','operationId','uploadId','expires','result']);
	valid(value.version===1 && value.operationId===id && value.owner===owner() && Number.isSafeInteger(value.expires));
	valid(value.uploadId===undefined || (typeof value.uploadId==='string' && uuid.test(value.uploadId)));
	const r=value.result;
	exact(r,['counts','warnings','sessionIds','uncovered']);
	valid(object(r.counts) && Object.values(r.counts).every(n=>typeof n==='number' && Number.isSafeInteger(n) && n>=0));
	valid(Array.isArray(r.warnings) && r.warnings.every(w=>typeof w==='string'));
	for(const list of [r.sessionIds,r.uncovered]) valid(Array.isArray(list) && list.every(s=>typeof s==='string' && fileId.test(s)));
	return value;
}

export async function readSuccess(operationId:string,uploadId?:string):Promise<ImportResult|undefined> {
	if(typeof operationId!=='string' || !uuid.test(operationId))return;
	if(await inspect(privatePath(transactions(),operationId,'journal.json')))throw blocked();
	const bytes=await readLive({kind:'success',id:operationId});
	if(!bytes)return;
	const saved=parseSuccess(bytes,operationId);
	if(saved.uploadId===uploadId && saved.expires>Date.now())return saved.result;
}

async function syncDir(dir:string) {
	// Windows does not support opening a directory for fsync through Node.
	if(process.platform==='win32')return;
	const fd=await fs.open(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
	try {await fd.sync();}
	catch(e) {if(!['EINVAL','ENOTSUP'].includes((e as NodeJS.ErrnoException).code??''))throw e;}
	finally {await fd.close();}
}
async function durableFile(file:string,bytes:Buffer) {
	const fd=await fs.open(file,'wx',0o600);
	try {await fd.writeFile(bytes);await fd.sync();}
	finally {await fd.close();}
}
async function checked(file:string,sha256?:string) {
	const stat=await inspect(file);
	valid(stat);
	bound(stat.size,limits.record);
	const fd=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW);
	try {
		const actual=await fd.stat();
		valid(actual.isFile() && actual.nlink===1 && actual.ino===stat.ino && actual.size===stat.size);
		const bytes=await fd.readFile();
		valid(bytes.length===stat.size && (sha256===undefined || digest(bytes)===sha256));
		return bytes;
	} finally {await fd.close();}
}

function saveJournal(dir:string,journal:Journal) {
	const text=JSON.stringify({...journal,sha256:digest(JSON.stringify(journal))});
	bound(Buffer.byteLength(text),limits.record);
	writeFileAtomicSync(privatePath(dir,'journal.json'),text,{mode:0o600});
}
function parseJournal(bytes:Buffer,id:string):Journal {
	const value=strictJson<Journal & {sha256:string}>(utf8(bytes));
	exact(value,['version','operationId','owner','state','targets','sha256']);
	const {sha256,...j}=value;
	valid(digest(JSON.stringify(j))===sha256 && j.operationId===id && j.owner===owner() && j.version===1);
	valid(j.state==='PREPARED'||j.state==='COMMITTED');
	valid(Array.isArray(j.targets) && j.targets.length>0 && j.targets.length<=limits.count+2);
	for(const [i,t] of j.targets.entries()) {
		exact(t,['key','old','next','missingDirs']);
		exact(t.key,['kind','id']);
		valid((t.old===null||hash(t.old)) && hash(t.next) && t.old!==t.next);
		valid(Number.isSafeInteger(t.missingDirs) && t.missingDirs>=0 && (!t.missingDirs || t.old===null));
		const {kind,id:keyId}=t.key;
		if(i===j.targets.length-1) valid(kind==='success' && keyId===id && t.old===null);
		else if(kind==='receipts') valid(i>0 && i===j.targets.length-2);
		else valid(kind!=='success' && kind!=='origin' && archiveKinds.includes(kind));
	}
	return j;
}

// Sync the parent of each newly created directory too. On rollback only
// remove directories known to have been missing, and only while empty.
async function syncParents(file:string,count:number,undo:boolean) {
	let dir=path.dirname(file);
	for(let i=0;i<count;i++) {
		valid(dir!==root() && dir!==archiveDir());
		if(undo) {
			if(await inspect(dir,true))await fs.rmdir(dir).catch(e=>{if(e.code!=='ENOTEMPTY' && e.code!=='EEXIST')throw e;});
		} else await syncDir(dir);
		dir=path.dirname(dir);
	}
	await syncDir(dir);
}
async function install(file:string,tmp:string,bytes:Buffer) {
	await ensureDirectory(path.dirname(file));
	await durableFile(tmp,bytes);
	await fs.rename(tmp,file);
}
async function liveHash(key:LocalKey) {
	const bytes=await readLive(key);
	return bytes ? digest(bytes) : null;
}

// Retirement is journal-first, after the decision and all live writes are
// durable. A stop during removal can leave only unpublished scratch files.
async function retire(dir:string) {
	await fs.unlink(privatePath(dir,'journal.json'));
	await syncDir(dir);
	await fs.rm(dir,{recursive:true});
	await syncDir(transactions());
}
async function recover(dir:string,id:string) {
	const j=parseJournal(await checked(privatePath(dir,'journal.json')),id);
	const files=new Set<string>();
	const undo:number[]=[];
	// Validate *all* evidence before undoing anything. A third live hash is
	// not ours to erase. Never consume the only backup during a rollback.
	for(const [i,t] of j.targets.entries()) {
		const file=await resolveTarget(t.key);
		valid(!files.has(file.toLowerCase()));files.add(file.toLowerCase());
		let parent=path.dirname(file);
		for(let n=0;n<t.missingDirs;n++) {
			valid(parent!==root() && parent!==archiveDir());
			parent=path.dirname(parent);
		}
		valid(await inspect(parent,true));
		if(t.old!==null)await checked(privatePath(dir,`old-${i}`),t.old);
		const bytes=await checked(privatePath(dir,`new-${i}`),t.next);
		if(t.key.kind==='success')parseSuccess(bytes,id);
		const current=await liveHash(t.key);
		valid(current===t.next || (j.state==='PREPARED' && current===t.old));
		if(current===t.next)undo.push(i);
		const tmp=await inspect(temporary(file,id,i));
		valid(!tmp || j.state==='PREPARED');
	}
	if(j.state==='PREPARED') {
		for(const [i,t] of j.targets.entries()) {
			const tmp=temporary(await resolveTarget(t.key),id,i);
			if(await inspect(tmp))await fs.unlink(tmp);
		}
		for(const i of undo.reverse()) {
			const t=j.targets[i]!,file=await resolveTarget(t.key);
			if(t.old===null)await fs.unlink(file);
			else await install(file,temporary(file,id,i),await checked(privatePath(dir,`old-${i}`),t.old));
		}
		for(const t of j.targets) {
			valid(await liveHash(t.key)===t.old);
			await syncParents(await resolveTarget(t.key),t.missingDirs,true);
		}
	}
	await retire(dir);
	return j.state;
}

export async function recoverTransactions():Promise<void> {
	try {
		const base=transactions();
		if(await inspect(base,true)) {
			let active:string|undefined;
			for(const id of await fs.readdir(base)) {
				const dir=privatePath(base,id);
				valid(uuid.test(id) && await inspect(dir,true));
				if(await inspect(privatePath(dir,'journal.json'))) {
					valid(!active);active=id;
				} else await fs.rm(dir,{recursive:true});
			}
			if(active)await recover(privatePath(base,active),active);
		}
		const saved=privatePath(archiveDir(),'success');
		if(await inspect(saved,true))for(const name of await fs.readdir(saved)) {
			const id=name.slice(0,-5);
			valid(name.endsWith('.json') && uuid.test(id));
			const file=privatePath(saved,name);
			if(parseSuccess(await checked(file),id).expires<=Date.now())await fs.unlink(file);
		}
	} catch {throw blocked();}
}

async function prepare(dir:string,operationId:string,changes:StagedRecord[],receipts:string|undefined,result:ImportResult,uploadId?:string) {
	const targets:Target[]=[];
	const seen=new Set<string>();
	const journal:Journal={version:1,operationId,owner:owner(),state:'PREPARED',targets};
	const device=(await fs.stat(dir)).dev;
	const {bavail,bsize}=await fs.statfs(dir,{bigint:true});
	let available=bavail*bsize-BigInt(MiB);
	async function add(key:LocalKey,bytes:Buffer) {
		bound(bytes.length,limits.record);
		const file=await resolveTarget(key),i=targets.length;
		valid(!seen.has(file.toLowerCase()));seen.add(file.toLowerCase());
		const old=await readLive(key);
		valid(key.kind!=='success' || !old);
		if(old?.equals(bytes))return;
		let missingDirs=0,parent=path.dirname(file);
		while(!await inspect(parent,true)) {
			valid(parent!==root());missingDirs++;parent=path.dirname(parent);
		}
		valid((await fs.stat(parent)).dev===device && !await inspect(temporary(file,operationId,i)));
		// Account for immutable copies, target-local replacement, undo scratch,
		// journal and allocation rounding, without credit for released blocks.
		available-=BigInt(2*(bytes.length+(old?.length??0))+1024)+BigInt(4+missingDirs)*bsize;
		if(available<0n)throw Object.assign(new Error('Insufficient space'),{code:'ENOSPC'});
		if(old)await durableFile(privatePath(dir,`old-${i}`),old);
		await durableFile(privatePath(dir,`new-${i}`),bytes);
		targets.push({key,old:old?digest(old):null,next:digest(bytes),missingDirs});
	}
	bound(changes.length,limits.count,'records');
	let total=0;
	for(const {kind,id,file,bytes,sha256} of changes) {
		valid(archiveKinds.includes(kind) && hash(sha256));
		const data=await checked(file,sha256);
		valid(data.length===bytes);
		bound(total+=bytes,limits.expanded);
		await add({kind,id},data);
	}
	if(targets.length && receipts!==undefined)await add({kind:'receipts',id:''},Buffer.from(receipts));
	const success=Buffer.from(JSON.stringify({version:1,owner:owner(),operationId,uploadId,expires:Date.now()+lifetime,result}));
	parseSuccess(success,operationId);
	await add({kind:'success',id:operationId},success);
	await syncDir(dir);
	saveJournal(dir,journal);
	await syncDir(dir);
	return journal;
}

export async function publish(operationId:string,changes:StagedRecord[],receipts:string|undefined,result:ImportResult,uploadId?:string):Promise<void> {
	valid(typeof operationId==='string' && uuid.test(operationId) && (uploadId===undefined || (typeof uploadId==='string' && uuid.test(uploadId))));
	if(await readSuccess(operationId,uploadId))return;
	const base=transactions(),dir=privatePath(base,operationId);
	try {
		await ensureDirectory(base);
		if((await fs.readdir(base)).length)throw blocked();
		await fs.mkdir(dir,{mode:0o700});
		let prepared=false;
		try {
			for(const parent of [base,archiveDir(),root()])await syncDir(parent);
			const journal=await prepare(dir,operationId,changes,receipts,result,uploadId);
			prepared=true;
			for(const [i,t] of journal.targets.entries()) {
				const file=await resolveTarget(t.key);
				valid(await liveHash(t.key)===t.old);
				await install(file,temporary(file,operationId,i),await checked(privatePath(dir,`new-${i}`),t.next));
				valid(await liveHash(t.key)===t.next);
				await syncParents(file,t.missingDirs,false);
			}
			saveJournal(dir,{...journal,state:'COMMITTED'});
			await syncDir(dir);
		} catch(error) {
			// A failed rename/sync may have landed. Trust only the on-disk
			// decision, never a progress counter or an in-memory commit flag.
			try {
				if(await inspect(privatePath(dir,'journal.json'))) {
					if(await recover(dir,operationId)==='COMMITTED')return;
				} else {
					valid(!prepared);
					await fs.rm(dir,{recursive:true});
				}
			} catch {throw blocked();}
			throw error;
		}
		try {await retire(dir);} catch {throw blocked();}
	} catch(error) {
		if(['ENOSPC','EDQUOT'].includes((error as NodeJS.ErrnoException).code??'')) {
			throw new ArchiveError(507,'storage_full','Insufficient space to safely import learning data.');
		}
		throw error;
	}
}
