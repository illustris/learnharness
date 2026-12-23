import {emit} from '../../core/event-bus.ts';
import type {SyncDirection} from '../../core/session-sync.ts';
import {scopedUser} from '../../core/user-context.ts';
import {workspaceInUse,workspaceOwner} from '../../core/workspace-use.ts';
import {onSessionChange,type SessionMutation} from '../../store/session-changes.ts';
import {permits,type Peer,type Share} from '../../store/session-sync.ts';

/** Empty is a decision exchange. Null means rediscover all eligible work. */
export type Hint=ReadonlySet<string>|null;
export function mergeHints(batch:Set<string>|null,hint:Hint) {
	if(!batch||!hint)return null;
	for(const id of hint) {
		batch.add(id);
		if(batch.size>256)return null;
	}
	return batch;
}
type Mode=SyncDirection|'off';
interface Sink {
	configure(owner:string,peerId:string,mode:Mode):void;
	wake(owner:string,peerId:string,hint:Hint):void;
}
type Invitation=Pick<Share,'offerId'|'source'|'state'|'present'|'lastError'>;
interface Link {
	role:Peer['role'];mode?:Mode;outgoing:boolean;autoOffer:boolean;autoAccept:Peer['autoAccept'];
	known:Set<string>;live:Map<string,Invitation>;
	count:number;conflicts:number;lastError?:string;lastRunAt?:string;result?:string;
	deferred?:{batch:Set<string>|null;timer:NodeJS.Timeout};
}
interface Projection {links:Map<string,Link>;unsubscribe:()=>void}
interface Registry {
	owners:Map<string,Projection>;
	automatic?:Sink;
	host?:{wake:Sink['wake'];drop(owner:string,peerId:string):void};
}
const shared=process as typeof process & {__lhSyncSignals?:Registry};
const registry:Registry=shared.__lhSyncSignals??={owners:new Map()};

export function installWatchSink(sink:NonNullable<Registry['host']>) {
	registry.host=sink;
}
export function installAutomaticSink(sink:Sink) {
	registry.automatic=sink;
	for(const [owner,{links}] of registry.owners)for(const [id,link] of links) {
		if(link.mode)sink.configure(owner,id,link.mode);
	}
}

function wake(owner:string,id:string,link:Link,hint:Hint,content=false) {
	const connector=link.role==='connector';
	const sink=connector?registry.automatic:registry.host;
	if(!sink||link.mode==='off')return;
	// The connector queue handles activity at dispatch, except for discovery:
	// after routing it looks like an empty (decision-only) exchange.
	if(!content||connector&&hint?.size!==0||!workspaceInUse()&&!link.deferred) {
		sink.wake(owner,id,hint);return;
	}
	if(link.deferred) {
		link.deferred.batch=mergeHints(link.deferred.batch,hint);return;
	}
	// A timer belongs to this owner and grant, never to an HTTP wait. Reindexing
	// swaps the projection, so look up the current entry before draining it.
	function flush() {
		const current=registry.owners.get(owner)?.links.get(id);
		if(!current?.deferred)return;
		const {batch}=current.deferred;
		delete current.deferred;
		wake(owner,id,current,batch,true);
	}
	link.deferred={batch:mergeHints(new Set(),hint),timer:setTimeout(flush,500).unref()};
}
const decisions=new Set<string>();
export function routeMutation(change:SessionMutation,sourcePeerId?:string):void {
	if(process.env.LH_OIDC_ISSUER!==undefined&&!scopedUser())return;
	const owner=workspaceOwner(),projection=registry.owners.get(owner);
	if(!projection)return;
	for(const [id,link] of projection.links) {
		if(id===sourcePeerId||link.mode==='off')continue;
		if(change.kind==='graph') {
			if(link.outgoing)for(const s of link.live.values())if(s.state==='accepted'&&s.present) {
				wake(owner,id,link,null,true);break;
			}
			continue;
		}
		const s=link.live.get(change.chatId);
		if(!s) {
			if(change.kind==='created'&&link.outgoing&&link.autoOffer&&!link.known.has(change.chatId))wake(owner,id,link,decisions,true);
		} else if(change.kind==='deleted'||change.kind==='created'&&!s.present) {
			wake(owner,id,link,decisions);
		} else if(link.outgoing&&s.state==='accepted'&&s.present) {
			wake(owner,id,link,new Set([s.offerId]),true);
		}
	}
}

function project(owner:string,p:Peer,prior?:Link) {
	const mode=p.role==='connector'?p.automatic:undefined;
	const outgoing=p.role==='host'?permits(p.allow,'pull'):permits(p.allow,'push')&&p.automatic!=='pull';
	const known=new Set<string>(),live=new Map<string,Invitation>();
	let changed=prior&&(prior.autoOffer!==!!p.autoOffer||prior.autoAccept!==(p.autoAccept??'off'));
	const counts=p.lastResult;
	const result=counts&&[counts.pushed,counts.pulled,counts.unchanged,counts.conflicts,counts.failed].join(':');
	let visible=!prior||prior.mode!==mode||prior.count!==p.shares.length||prior.lastRunAt!==p.lastRunAt||
		prior.lastError!==p.lastError||prior.result!==result;
	let accepted:Set<string>|null=new Set(),conflicts=0;
	for(const {chatId,offerId,state,source,present,lastError} of p.shares) {
		known.add(chatId);
		if(state==='conflict')conflicts++;
		if(state!=='accepted'&&state!=='offered')continue;
		live.set(chatId,{offerId,state,source,present,lastError});
		if(!prior)continue;
		const before=prior.live.get(chatId),added=before?.offerId!==offerId;
		if(added||before.state!==state||before.present!==present||before.lastError!==lastError)visible=true;
		if(added&&source===p.role||!added&&state==='offered'&&before.present!==present)changed=true;
		if(source!==p.role&&state==='accepted'&&(added||before.state!=='accepted')) {
			changed=true;
			if(accepted&&accepted.add(offerId).size>256)accepted=null;
		}
	}
	if(prior)for(const [chatId,s] of prior.live)if(live.get(chatId)?.offerId!==s.offerId)changed=true;
	const deferred=prior?.mode===mode?prior?.deferred:undefined;
	if(!deferred&&prior?.deferred)clearTimeout(prior.deferred.timer);
	const link:Link={role:p.role,mode,outgoing,autoOffer:!!p.autoOffer,autoAccept:p.autoAccept??'off',known,live,deferred,
		count:p.shares.length,conflicts,lastError:p.lastError,lastRunAt:p.lastRunAt,result};
	if(mode&&mode!==prior?.mode)registry.automatic?.configure(owner,p.id,mode);
	if(changed)wake(owner,p.id,link,accepted);
	return {link,visible:visible||changed||prior?.conflicts!==conflicts};
}

/** Only called after publication or a clean read. No receipts or credentials. */
export function indexSyncPeers(list:Peer[],published=false):void {
	const owner=workspaceOwner(),prior=registry.owners.get(owner);
	if(!prior&&!list.length)return;
	const links=new Map<string,Link>();
	let visible=prior?.links.size!==list.length;
	for(const p of list) {
		const next=project(owner,p,prior?.links.get(p.id));
		links.set(p.id,next.link);
		visible||=next.visible;
	}
	if(prior)for(const [id,link] of prior.links)if(!links.has(id)) {
		if(link.deferred)clearTimeout(link.deferred.timer);
		if(link.role==='host')registry.host?.drop(owner,id);
		else registry.automatic?.configure(owner,id,'off');
	}
	if(list.length)registry.owners.set(owner,{links,unsubscribe:prior?.unsubscribe??onSessionChange(routeMutation)});
	else if(prior) {prior.unsubscribe();registry.owners.delete(owner);}
	if(visible&&(published||prior))emit('session-sync-changed',{});
}
