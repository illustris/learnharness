import {randomUUID} from 'node:crypto';
import {stat} from 'node:fs/promises';
import {archiveCanonical} from '../../core/learning-archives.ts';
import {withWorkspaceUse} from '../../core/workspace-use.ts';
import {bundleIndex} from '../../store/learning-archives/bundles.ts';
import {heavy} from '../../store/learning-archives/capacity.ts';
import {ensureDirectory,owner} from '../../store/learning-archives/paths.ts';
import {bound,charge,digest,limits,privatePath,valid,type PortableSnapshot} from '../../store/learning-archives/records.ts';
import {permits,type Peer,type Share} from '../../store/session-sync.ts';
import {sessionReceipt} from '../learning-archives/ancestry.ts';
import {readArchive,writeArchive} from '../learning-archives/codec.ts';
import {prepareExport} from '../learning-archives/export.ts';
import {historyPolicy} from '../learning-archives/history.ts';
import {notifyImport} from '../learning-archives/notify.ts';
import {discard,operation,type Upload} from '../learning-archives/operations.ts';
import {planImport,type HistoryPolicy} from '../learning-archives/planner.ts';
import {branchKey,receiptBook} from '../learning-archives/receipts.ts';
import {ensureRecovered} from '../learning-archives/recovery.ts';
import {archiveHash} from '../learning-archives/review.ts';
import {captureWorkspace,commitPlan} from '../learning-archives/workspace.ts';
import {failure,requireSync} from './errors.ts';
import {activity,checkGrant,current,end,localOrigin,locked,outbound,reconcile,save,update} from './state.ts';

export interface Transfer {peerId:string;offerId:string;originId:string;token?:string}
const syncHistory:HistoryPolicy={
	portable(input) {
		const bundle=historyPolicy.portable(input);
		delete bundle.chat.settings;
		return bundle;
	},
	validate(bundle) {
		valid(!('settings' in bundle.chat));historyPolicy.validate(bundle);
	},
	install(result,previous) {
		const installed=historyPolicy.install(result,previous);
		if(previous?.chat.settings)installed.bundle.chat.settings=previous.chat.settings;
		return installed;
	},
};
const kinds=['chat','job','nodes','chains','sessions','coverage','organization','positions','graph-format'];
const options={mode:'merge',graph:'preserve'} as const;
const optionsHash=digest(archiveCanonical(options));
function revisionOf(snapshot:PortableSnapshot) {return digest(archiveCanonical(snapshot.manifest.entries));}
async function selected(snapshot:PortableSnapshot,s:Share) {
	valid(snapshot.manifest.scope==='sessions'&&snapshot.records.every((r,i)=>{
		const prev=snapshot.records[i-1];
		return kinds.includes(r.kind)&&(!prev||prev.kind<r.kind||prev.kind===r.kind&&prev.id<r.id);
	}));
	const index=await bundleIndex(snapshot.records,false,[]);
	valid(index.chats.size===1&&index.chats.has(s.chatId)&&!index.orphans.length);
	const bundle=await index.load(s.chatId);
	valid(branchKey(bundle.chat)===s.identity&&!('settings' in bundle.chat));
	return bundle;
}

function permission(list:Peer[],ref:Transfer,sending:boolean) {
	const p=list.find(p=>p.id===ref.peerId);
	if(ref.token!==undefined)checkGrant(p,ref.token);
	else requireSync(p?.role==='connector','not_found');
	requireSync(p.remoteOriginId===ref.originId,'origin_mismatch');
	const s=p.shares.find(s=>s.offerId===ref.offerId);
	requireSync(s?.state==='accepted','not_found');
	const direction=sending?outbound(p):p.role==='host'?'push':'pull';
	requireSync(permits(p.allow,direction),'forbidden');
	return s;
}
// Called under the writer, including immediately before publication. The
// lease must end before commitPlan takes its exclusive cut.
async function inspectTransfer(ref:Transfer,sending:boolean) {
	const list=await current(),s=permission(list,ref,sending);
	const info=await reconcile(s);
	if(s.state!=='accepted') {
		await save(list);throw failure(s.state==='conflict'?'session_conflict':'not_found');
	}
	return {list,s,occupied:!!info,originId:await localOrigin()};
}
export function checkTransfer(ref:Transfer,sending:boolean) {
	return locked(()=>withWorkspaceUse(()=>inspectTransfer(ref,sending)));
}
async function stage() {
	await ensureRecovered();
	const op=operation();
	try {await ensureDirectory(op.dir);return op;}
	catch(e) {op.space.release();throw e;}
}
export async function stageUpload(size:number):Promise<Upload> {
	requireSync(Number.isSafeInteger(size)&&size>0);bound(size,limits.zip);
	const op=await stage();
	try {
		await op.space.run(async()=>charge(size));
		return {...op,file:privatePath(op.dir,'upload'),size,offset:0,cancelled:false,committing:false};
	} catch(e) {await discard(op);throw e;}
}
export async function freeze(ref:Transfer,request:AbortSignal) {
	const {s,originId}=await checkTransfer(ref,true);
	if(!s.present)return;
	const op=await stage(),work=activity(ref.peerId,s);
	const signal=AbortSignal.any([work.signal,request]);
	const dispose=async()=>{work.release();await discard(op);};
	try {
		const frozen=await op.space.run(()=>heavy(async()=>{
			signal.throwIfAborted();
			const selection={scope:'sessions' as const,chatIds:[s.chatId]};
			const inventory=await captureWorkspace(op.dir,selection);
			const {snapshot}=await prepareExport(inventory,selection,op.dir,syncHistory.portable);
			snapshot.manifest.originId=originId;
			const bundle=await selected(snapshot,s),revision=revisionOf(snapshot);
			if(revision===s.clean)return;
			const file=privatePath(op.dir,'download'),deliveryId=randomUUID();
			await writeArchive(snapshot,file,signal);
			const size=(await stat(file)).size;
			const base=sessionReceipt(bundle,bundle);
			await update(async list=>{
				const now=permission(list,ref,true);
				requireSync(now.present&&now.received===s.received&&now.clean===s.clean,'preview_stale');
				await reconcile(now);signal.throwIfAborted();
				if(now.state==='accepted')now.pending={deliveryId,revision,base};
			});
			signal.throwIfAborted();
			return {file,size,revision,deliveryId,dispose,signal};
		}));
		if(!frozen)await dispose();
		return frozen;
	} catch(e) {await dispose();throw e;}
}

export function promote(s:Share,deliveryId:string) {
	if(s.state!=='accepted'||s.pending?.deliveryId!==deliveryId)return;
	s.clean=s.pending.revision;s.base=s.pending.base;
	delete s.pending;delete s.lastError;
}
export function acknowledge(ref:Transfer,deliveryId:string) {
	return update(list=>promote(permission(list,ref,true),deliveryId));
}
export async function receive(ref:Transfer,op:Upload,deliveryId:string,revision:string,signal:AbortSignal) {
	valid(op.owner===owner()&&op.offset===op.size);
	const {s}=await checkTransfer(ref,false);
	if(s.received===deliveryId)return;
	await op.space.run(()=>heavy(async()=>{
		signal.throwIfAborted();
		const hash=await archiveHash(op.file),snapshot=await readArchive(op.file,op.dir,signal);
		valid(revisionOf(snapshot)===revision&&snapshot.manifest.originId===ref.originId);
		const bundle=await selected(snapshot,s),base=sessionReceipt(bundle,bundle);
		const inventory=await captureWorkspace(op.dir);
		const plan=await planImport(snapshot,inventory,options,op.dir,{...syncHistory,sync:{base:s.base}});
		const {review}=plan,row=review.sessions[0];
		const branches=receiptBook(inventory.receipts,ref.originId).origin.branches[s.identity]??[];
		const replay=branches.some(b=>b.id===s.chatId&&b.original.snapshot===base.snapshot);
		const boundPlan={...plan,owner:op.owner,uploadId:op.id,archiveHash:hash,optionsHash};
		const checkedHash=await archiveHash(op.file);
		await locked(async()=>{
			const {list,s:now,occupied}=await withWorkspaceUse(()=>inspectTransfer(ref,false));
			if(now.received===deliveryId)return;
			requireSync(now.present===s.present&&now.received===s.received&&now.base?.snapshot===s.base?.snapshot,'preview_stale');
			signal.throwIfAborted();
			const ready=review.canApply&&review.sessions.length===1&&row&&row.targetId===s.chatId&&!row.targets&&
				(row.action==='create'&&!now.present&&!occupied||row.action==='advance'||row.status==='identical'||row.status==='destination-ahead');
			if(!ready||(!now.present&&occupied&&!replay)) {
				const deleted=!occupied&&branches.some(b=>b.id===s.chatId);
				end(now,deleted?'stopped':'conflict');
				await withWorkspaceUse(()=>save(list));throw failure(deleted?'not_found':'session_conflict');
			}
			if(plan.changes.length) {
				await commitPlan(boundPlan,op.dir,checkedHash,optionsHash);
				notifyImport(plan,ref.peerId);
				now.clean=revision;
			}
			now.present=true;now.received=deliveryId;now.base=base;
			delete now.pending;delete now.lastError;
			await withWorkspaceUse(()=>save(list));
		});
	}));
}
