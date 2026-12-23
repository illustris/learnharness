import {randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import type {SyncDirection,SyncPeerStatus} from '../../core/session-sync.ts';
import {withWorkspaceUse,waitForArchiveCut} from '../../core/workspace-use.ts';
import {validateChat} from '../../store/learning-archives/chat.ts';
import {readLive,recordIds} from '../../store/learning-archives/inventory.ts';
import {object,strictJson} from '../../store/learning-archives/json.ts';
import {owner} from '../../store/learning-archives/paths.ts';
import {bound,digest,limits,utf8} from '../../store/learning-archives/records.ts';
import {permits,readPeers,writePeers,type Peer,type Host,type Share} from '../../store/session-sync.ts';
import {hostedConfig} from '../hosted-config.ts';
import {ensureSyncOrigin,readOrigin} from '../learning-archives/origin.ts';
import {branchKey} from '../learning-archives/receipts.ts';
import {selection} from '../learning-archives/selection.ts';
import {failure,requireSync} from './errors.ts';

interface Activity {key:string;peerId:string;offerId?:string;chatId?:string;controller:AbortController}
interface Registry {
	writers:Map<string,Promise<void>>;
	grants:Map<string,Map<string,string>>;
	connectors:Map<string,string[]>;
	active:Set<Activity>;
	deleted:Map<string,Set<string>>;
}
const shared=process as typeof process & {__lhSyncState?:Registry};
const registry:Registry=shared.__lhSyncState??={writers:new Map(),grants:new Map(),connectors:new Map(),active:new Set(),deleted:new Map()};
export const connectors=registry.connectors;

export function activity(peerId:string,share?:Share) {
	const item:Activity={key:owner(),peerId,offerId:share?.offerId,chatId:share?.chatId,controller:new AbortController()};
	registry.active.add(item);
	return {signal:item.controller.signal,release:()=>registry.active.delete(item)};
}
function cancel(matches:(item:Activity)=>boolean) {
	const key=owner();
	for(const item of registry.active)if(item.key===key&&matches(item))item.controller.abort();
}
function index(list:Peer[]) {
	const key=owner();
	for(const [hash,entries] of registry.grants) {
		entries.delete(key);
		if(!entries.size)registry.grants.delete(hash);
	}
	const enabled:string[]=[];
	for(const p of list) {
		if(p.role==='host') {
			let entries=registry.grants.get(p.tokenHash);
			if(!entries)registry.grants.set(p.tokenHash,entries=new Map());
			entries.set(key,p.id);
		} else if(p.automatic!=='off')enabled.push(p.id);
	}
	if(enabled.length)connectors.set(key,enabled);else connectors.delete(key);
	cancel(a=>!list.some(p=>p.id===a.peerId&&(!a.offerId||p.shares.some(s=>s.offerId===a.offerId&&s.state==='accepted'))));
}
export function grantFor(token:string) {
	const entries=registry.grants.get(digest(token));
	if(entries?.size!==1)return;
	for(const [key,peerId] of entries)if(key.startsWith('user:'))return {tag:key.slice(5),peerId};
}
export function checkGrant(p:Peer|undefined,token:string):asserts p is Host {
	requireSync(p?.role==='host'&&grantFor(token)?.peerId===p.id&&timingSafeEqual(Buffer.from(p.tokenHash,'hex'),Buffer.from(digest(token),'hex')),'unauthorized');
}
export async function authorize(token:string,peerId:string) {
	const p=(await peers()).find(p=>p.id===peerId);
	checkGrant(p,token);return p;
}

// Only state transitions and the final cut use this queue. Never put a
// network await or a full-run lease here. Each caller retains its own scope.
export async function locked<T>(fn:()=>Promise<T>) {
	const key=owner(),previous=registry.writers.get(key);
	const {promise,resolve}=Promise.withResolvers<void>();
	registry.writers.set(key,promise);
	try {await previous;return await fn();}
	finally {resolve();if(registry.writers.get(key)===promise)registry.writers.delete(key);}
}
export async function localOrigin() {
	const id=await readOrigin();requireSync(id,'origin_mismatch');return id;
}
export function live(s:Share) {return s.state==='offered'||s.state==='accepted';}
export function end(s:Share,state:'conflict'|'stopped') {
	if(s.state!=='conflict')s.state=state;
	delete s.clean;delete s.base;delete s.pending;delete s.received;delete s.lastError;
}
export function findPeer(list:Peer[],id:string) {
	const p=list.find(p=>p.id===id);requireSync(p,'not_found');return p;
}
export function outbound(p:Peer) {return p.role==='host'?'pull':'push';}
export function envelope(p:Peer,originId:string) {
	const offers=[],accepted=[],closed=[],acks=[];
	for(const s of p.shares) {
		const {offerId,chatId,identity,title,state,received}=s;
		if(state==='conflict'||state==='stopped') {closed.push({offerId,reason:state});continue;}
		if(s.source===p.role)offers.push({offerId,chatId,identity,title});
		else if(state==='accepted')accepted.push(offerId);
		if(received)acks.push({offerId,received});
	}
	const data={v:1,op:'exchange',originId,offers,accepted,closed,acks,...(p.role==='host'&&{allow:p.allow})};
	bound(Buffer.byteLength(JSON.stringify(data)),limits.manifest);
	return data;
}
export async function save(list:Peer[]) {
	if(list.length) {
		const origin=await localOrigin();
		for(const p of list)envelope(p,origin);
	}
	await writePeers(list);index(list);
}
export async function current() {
	const list=await readPeers();
	if(list.length)await localOrigin();
	const deleted=registry.deleted.get(owner());
	if(deleted)for(const p of list)for(const s of p.shares)if(deleted.has(s.chatId))end(s,'stopped');
	return list;
}
export function peers() {return locked(()=>withWorkspaceUse(current));}
export function update<T>(fn:(list:Peer[])=>T|Promise<T>) {
	return locked(()=>withWorkspaceUse(async()=>{
		const list=await current();
		const result=await fn(list);
		await save(list);return result;
	}));
}
export async function chatInfo(id:string) {
	const bytes=await readLive({kind:'chat',id});if(!bytes)return;
	const chat=strictJson(utf8(bytes));
	if(object(chat)) {
		delete chat.antigravityResume;
		if(Array.isArray(chat.sideChats))for(const thread of chat.sideChats)if(object(thread))delete thread.antigravityResume;
	}
	validateChat(chat,id,[],true);
	return {identity:branchKey(chat),title:chat.title};
}
export async function reconcile(s:Share) {
	if(!live(s))return;
	const info=await chatInfo(s.chatId);
	if(s.present&&!info)end(s,'stopped');
	else if(info&&info.identity!==s.identity)end(s,'conflict');
	else if(s.state==='offered')s.present=!!info;
	// A newly occupied accepted target is never a source. Only the import
	// planner can distinguish a committed replay from intervening creation.
	return info;
}
export async function loadOwner(exchangePeerId?:string) {
	await locked(()=>withWorkspaceUse(async()=>{
		const list=await current();let changed=false;
		for(const p of list) {
			if(exchangePeerId&&p.id!==exchangePeerId)continue;
			for(const s of p.shares)if(live(s)) {
				const before=s.present;
				await reconcile(s);if(!live(s)||s.present!==before)changed=true;
			}
			// Discover new sessions when preparing a connector exchange, not
			// during status polling or startup grant indexing.
			if(exchangePeerId&&await queueAutomaticOffers(p))changed=true;
		}
		if(changed)await save(list);else index(list);
	}));
}
export function invalidateShares(chatId:string) {
	const key=owner();
	cancel(a=>a.chatId===chatId);
	let deleted=registry.deleted.get(key);
	if(!deleted)registry.deleted.set(key,deleted=new Set());
	deleted.add(chatId);
	void locked(async()=>{
		await waitForArchiveCut();
		await withWorkspaceUse(async()=>{
			const list=await readPeers();let changed=false;
			for(const p of list)for(const s of p.shares)if(live(s)&&s.chatId===chatId){end(s,'stopped');changed=true;}
			if(changed)await save(list);
			deleted.delete(chatId);if(!deleted.size)registry.deleted.delete(key);
		});
	}).catch(()=>{/* Keep the deletion fenced even if the private store failed. */});
}
export function linkName(value:unknown) {
	requireSync(typeof value==='string'&&value.trim().length>0&&value.trim().length<=80);return value.trim();
}
export async function issue(name:string,allow:SyncDirection) {
	requireSync(hostedConfig(),'forbidden');name=linkName(name);
	await locked(ensureSyncOrigin);
	const token='lhs1_'+randomBytes(32).toString('base64url');
	await update(list=>{list.push({id:randomUUID(),name,role:'host',allow,shares:[],tokenHash:digest(token)});});
	return token;
}
export function remove(id:string) {
	return update(list=>{list.splice(list.indexOf(findPeer(list,id)),1);});
}
async function queueOffer(p:Peer,chatId:string) {
	const info=await chatInfo(chatId);
	if(!info)return false;
	p.shares.push({offerId:randomUUID(),chatId,...info,source:p.role,state:'offered',present:true});
	return true;
}

// Run under the owner writer. All prior decisions, including a decline or
// conflict, reserve the ID. Only an explicit manual offer can reopen it.
export async function queueAutomaticOffers(p:Peer) {
	if(!p.autoOffer)return false;
	const known=new Set(p.shares.map(s=>s.chatId));
	const before=p.shares.length;
	for await(const chatId of recordIds('chat')) {
		if(!known.has(chatId))await queueOffer(p,chatId);
	}
	return p.shares.length!==before;
}
export function setAutoOffer(id:string,enabled:boolean) {
	return update(async list=>{
		const p=findPeer(list,id);
		requireSync(permits(p.allow,outbound(p)),'forbidden');
		p.autoOffer=enabled;
		if(enabled)await queueAutomaticOffers(p);
	});
}
export async function offer(id:string,chatIds:string[]) {
	try {selection({scope:'sessions',chatIds});}catch {throw failure('invalid_body');}
	await update(async list=>{
		const p=findPeer(list,id);requireSync(permits(p.allow,outbound(p)),'forbidden');
		const active=new Set(p.shares.filter(live).map(s=>s.chatId));
		for(const chatId of chatIds) {
			requireSync(!active.has(chatId),'selection_stale');
			requireSync(await queueOffer(p,chatId),'not_found');
		}
	});
}
// Called under the owner writer after reconciling incoming offers. A new
// invitation ID must not bypass a prior stop or conflict for this session.
export function acceptIncoming(p:Peer) {
	if(!p.autoAccept||p.autoAccept==='off')return;
	const excluded=new Set<string>();
	for(const s of p.shares)if(!live(s))excluded.add(s.chatId);
	for(const s of p.shares) {
		if(s.state!=='offered'||s.source===p.role||excluded.has(s.chatId))continue;
		if(!s.present||p.autoAccept==='all')s.state='accepted';
	}
}
export function setAutoAccept(id:string,mode:SyncPeerStatus['autoAccept']) {
	return update(async list=>{
		const p=findPeer(list,id);
		requireSync(permits(p.allow,p.role==='host'?'push':'pull'),'forbidden');
		p.autoAccept=mode;
		if(mode==='off')return;
		for(const s of p.shares)if(s.state==='offered'&&s.source!==p.role)await reconcile(s);
		acceptIncoming(p);
	});
}
export async function accept(id:string,offerId:string,present:boolean) {
	const result=await update(async list=>{
		const p=findPeer(list,id),s=p.shares.find(s=>s.offerId===offerId);
		requireSync(s?.state==='offered','selection_stale');requireSync(s.source!==p.role,'forbidden');
		await reconcile(s);
		if(!live(s)||s.present!==present)return false;
		s.state='accepted';return true;
	});
	requireSync(result,'selection_stale');
}
export function stop(id:string,offerId:string) {
	return update(list=>{
		const s=findPeer(list,id).shares.find(s=>s.offerId===offerId);
		requireSync(s&&live(s),'selection_stale');end(s,'stopped');
	});
}
