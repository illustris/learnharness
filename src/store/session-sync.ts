import {readPrivateFile} from './learning-archives/inventory.ts';
import type {SessionReceipt} from '../core/learning-archives.ts';
import type {SyncDirection,SyncPeerStatus,SyncRunResult,SyncShareStatus} from '../core/session-sync.ts';
import {writeFileAtomicSync} from './atomic-write.ts';
import {exact,object,strictJson} from './learning-archives/json.ts';
import {archiveDir,ensureDirectory} from './learning-archives/paths.ts';
import {bound,digest,fileId,limits,privatePath,utf8,uuid,valid} from './learning-archives/records.ts';

export type Share = SyncShareStatus & {
	identity:string;
	received?:string;
	clean?:string;
	base?:SessionReceipt;
	pending?:{deliveryId:string;revision:string;base:SessionReceipt};
};
type Common = Pick<SyncPeerStatus,'id'|'name'|'allow'|'lastRunAt'|'lastResult'|'lastError'> &
	Partial<Pick<SyncPeerStatus,'autoOffer'|'autoAccept'>> & {shares:Share[]};
export type Host = Common & {role:'host';tokenHash:string;remoteOriginId?:string};
export type Connector = Common & {
	role:'connector';origin:string;token:string;remoteOriginId:string;automatic:SyncDirection|'off';
};
export type Peer = Host | Connector;

export const tokenPattern=/^lhs1_[A-Za-z0-9_-]{43}$/;
export const hashPattern=/^[0-9a-f]{64}$/;
export function isDirection(value:unknown):value is SyncDirection {
	return value==='push'||value==='pull'||value==='both';
}
export function isAutoAccept(value:unknown):value is SyncPeerStatus['autoAccept'] {
	return value==='off'||value==='new'||value==='all';
}
export function permits(allow:SyncDirection,direction:SyncDirection):boolean {
	return allow==='both'||allow===direction;
}

// Only fixed local codes may appear in status, never remote diagnostics.
const errors=[
	'unauthorized','peer_unauthorized','forbidden','invalid_body','not_found','archive_limit',
	'invalid_archive','origin_mismatch','session_conflict','workspace_busy','preview_stale',
	'archive_capacity','archive_recovery_required','storage_full','upload_offset','selection_stale',
	'sync_busy','network_error','peer_unavailable','invalid_response','timeout','cancelled',
];
const isHash=(value:unknown)=>typeof value==='string'&&hashPattern.test(value);
const isId=(value:unknown)=>typeof value==='string'&&uuid.test(value);
const counters=['pushed','pulled','unchanged','conflicts','failed'] as const;
function checkResult(result:SyncRunResult) {
	exact(result,[...counters]);
	for(const key of counters) valid(Number.isSafeInteger(result[key])&&result[key]>=0);
}

const fixedComponents=['title','tree','settings.model','settings.thinkingLevel'];
function checkReceipt(receipt:SessionReceipt) {
	exact(receipt,['source','destination','prefix','snapshot']);
	valid(isHash(receipt.snapshot)&&Array.isArray(receipt.prefix)&&receipt.prefix.every(isHash));
	for(const fields of [receipt.source,receipt.destination]) {
		valid(object(fields)&&fixedComponents.every(key=>isHash(fields[key])));
		for(const key of Object.keys(fields)) {
			valid(fixedComponents.includes(key)||/^(open|inverted):.+$/u.test(key));
			valid(isHash(fields[key]));
		}
	}
}

const shareKeys=['offerId','chatId','identity','title','source','state','present','lastError','received','clean','base','pending'];
function checkShares(peer:Peer) {
	valid(Array.isArray(peer.shares));
	const offers=new Set<string>(),live=new Set<string>();
	for(const share of peer.shares) {
		exact(share,shareKeys);
		const {offerId,chatId,identity,title,source,state,present,lastError,received,clean,base,pending}=share;
		valid(isId(offerId)&&!offers.has(offerId));
		offers.add(offerId);
		valid(typeof chatId==='string'&&fileId.test(chatId)&&isHash(identity)&&typeof title==='string');
		valid(typeof present==='boolean'&&(source==='host'||source==='connector'));
		valid(lastError===undefined||errors.includes(lastError));
		valid(permits(peer.allow,source==='host'?'pull':'push'));
		if(state==='offered'||state==='accepted') {
			valid(!live.has(chatId));
			live.add(chatId);
			valid(source!==peer.role||present);
			valid(peer.remoteOriginId!==undefined||(source===peer.role&&state==='offered'));
		} else valid(state==='stopped'||state==='conflict');
		if(state!=='accepted'||!present) {
			valid(received===undefined&&clean===undefined&&base===undefined&&pending===undefined);
			continue;
		}
		if(base!==undefined) checkReceipt(base);
		if(clean!==undefined) valid(isHash(clean)&&base!==undefined);
		if(received!==undefined) valid(isId(received)&&base!==undefined&&permits(peer.allow,peer.role==='host'?'push':'pull'));
		if(pending!==undefined) {
			valid(permits(peer.allow,peer.role==='host'?'pull':'push'));
			exact(pending,['deliveryId','revision','base']);
			valid(isId(pending.deliveryId)&&isHash(pending.revision));
			checkReceipt(pending.base);
		}
	}
}

const commonKeys=['id','name','role','allow','remoteOriginId','shares','autoOffer','autoAccept','lastRunAt','lastResult','lastError'];
const hostKeys=[...commonKeys,'tokenHash'],connectorKeys=[...commonKeys,'origin','token','automatic'];
function decode(source:string):Peer[] {
	const record=strictJson<{version:1;peers:Peer[]}>(source);
	exact(record,['version','peers']);
	valid(record.version===1&&Array.isArray(record.peers));
	const ids=new Set<string>(),credentials=new Set<string>();
	for(const peer of record.peers) {
		valid(object(peer));
		exact(peer,peer.role==='host'?hostKeys:connectorKeys);
		valid(isId(peer.id)&&!ids.has(peer.id));
		ids.add(peer.id);
		valid(typeof peer.name==='string'&&peer.name===peer.name.trim()&&peer.name.length>=1&&peer.name.length<=80);
		valid(isDirection(peer.allow));
		valid(peer.autoOffer===undefined||typeof peer.autoOffer==='boolean');
		valid(!peer.autoOffer||permits(peer.allow,peer.role==='host'?'pull':'push'));
		valid(peer.autoAccept===undefined||isAutoAccept(peer.autoAccept));
		valid(!peer.autoAccept||peer.autoAccept==='off'||permits(peer.allow,peer.role==='host'?'push':'pull'));
		valid(peer.lastError===undefined||errors.includes(peer.lastError));
		if(peer.lastRunAt!==undefined) {
			const time=peer.lastRunAt;
			valid(typeof time==='string'&&Number.isFinite(Date.parse(time))&&new Date(time).toISOString()===time);
		}
		if(peer.lastResult!==undefined) checkResult(peer.lastResult);
		if(peer.role==='host') {
			valid(isHash(peer.tokenHash)&&(peer.remoteOriginId===undefined||isId(peer.remoteOriginId)));
		} else {
			valid(peer.role==='connector'&&isId(peer.remoteOriginId));
			valid(typeof peer.token==='string'&&tokenPattern.test(peer.token));
			valid(peer.automatic==='off'||(isDirection(peer.automatic)&&permits(peer.allow,peer.automatic)));
			valid(typeof peer.origin==='string'&&peer.origin.startsWith('https://')&&URL.canParse(peer.origin)&&new URL(peer.origin).origin===peer.origin);
		}
		const hash=peer.role==='host'?peer.tokenHash:digest(peer.token);
		valid(!credentials.has(hash));
		credentials.add(hash);
		checkShares(peer);
	}
	return record.peers;
}

export async function readPeers():Promise<Peer[]> {
	const file=privatePath(archiveDir(),'session-sync.json');
	const bytes=await readPrivateFile(file,limits.record,true);
	return bytes?decode(utf8(bytes)):[];
}

/** The caller serializes owner mutations. Never repair a corrupt registry by overwriting it. */
export async function writePeers(peers:Peer[]):Promise<void> {
	const source=JSON.stringify({version:1,peers});
	bound(Buffer.byteLength(source),limits.record);
	decode(source);
	const dir=await ensureDirectory(archiveDir());
	await readPeers();
	writeFileAtomicSync(privatePath(dir,'session-sync.json'),source,{mode:0o600});
}
