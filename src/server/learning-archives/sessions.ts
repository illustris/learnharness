import {randomUUID} from 'node:crypto';
import {compareSession,normalizedSession,type ImportOptions,type SessionBundle,type SessionReceipt,type SessionReview} from '../../core/learning-archives.ts';
import type {BundleIndex} from '../../store/learning-archives/bundles.ts';
import {markerJobIds} from '../../store/learning-archives/jobs.ts';
import {chooseBranch,matchingBase,sessionHash,sessionReceipt} from './ancestry.ts';
import {branchKey,type Branch,type OriginReceipt} from './receipts.ts';
import {admitPin} from './models.ts';
import {choice} from './selection.ts';

export interface SessionRoute {
	id:string;target:string;key:string;jobs:Map<string,string>;branch?:Branch;ties:string[];
	deleted:boolean;reserved:boolean;fork?:string;forkJobs?:Map<string,string>;
}
export interface SessionPlanning {
	sync?:{base?:SessionReceipt};
	local:BundleIndex;incoming:BundleIndex;receipt:OriginReceipt;options:ImportOptions;
	reserved:Set<string>; warnings:string[];
	portable:(bundle:SessionBundle)=>SessionBundle;
}
export async function reserveSessions(plan:SessionPlanning) {
	const {incoming,local,options,receipt,reserved}=plan;
	const routes=new Map<string,SessionRoute>();
	for(const id of Object.keys(options.sessionActions??{})) choice(incoming.chats.has(id));
	const usedJobs=new Set(local.owners.keys());
	for(const id of incoming.chats.keys()) {
		const bundle=await incoming.load(id);
		const key=branchKey(bundle.chat),branches=receipt.branches[key]??[];
		const selected=options.sessionActions?.[id];
		const best=chooseBranch(bundle,branches.map(b=>({id:b.id,receipt:b.original})));
		if(selected?.targetId) choice(best.includes(selected.targetId)||(!best.length && selected.targetId===id));
		const target=selected?.targetId??best[0]??id;
		const branch=branches.find(b=>b.id===target);
		const deleted=!!branch && !local.chats.has(target);
		const blocked=reserved.has(target) && !local.chats.has(target);
		const jobs=new Map<string,string>();
		for(const jobId of [...new Set([...bundle.jobs.map(j=>j.id),...markerJobIds(bundle.chat)])]) {
			const previous=branch?.jobs[jobId];
			const job=previous??jobId;
			const mapped=usedJobs.has(job) && local.owners.get(job)!==target?`job_${randomUUID()}`:job;
			jobs.set(jobId,mapped);usedJobs.add(mapped);
		}
		const route:SessionRoute={id,key,target,branch,deleted,reserved:blocked,jobs,ties:best.length>1&&!selected?.targetId?best:[]};
		if(selected?.action==='fork') {
			route.fork=`chat_${randomUUID()}`;
			route.forkJobs=new Map([...jobs.keys()].map(jobId=>[jobId,`job_${randomUUID()}`]));
		}
		routes.set(id,route);
	}
	return routes;
}
export interface SessionDecision {
	row:SessionReview;original:SessionBundle;source:SessionBundle;local?:SessionBundle;result?:SessionBundle;
}
export async function classify(plan:SessionPlanning,route:SessionRoute,remap:(bundle:SessionBundle,fork:boolean)=>SessionBundle):Promise<SessionDecision> {
	const {id,target,branch,deleted,reserved,ties}=route;
	const original=await plan.incoming.load(id);
	const local=plan.local.chats.has(target)?plan.portable(await plan.local.load(target)):undefined;
	function mapped(fork:boolean) {
		const bundle=remap(original,fork);
		const pin=admitPin(bundle.chat.settings,plan.warnings,fork?undefined:local?.chat.settings);
		if(pin) bundle.chat.settings=pin;else delete bundle.chat.settings;
		return bundle;
	}
	const source=mapped(false);
	const shared=plan.sync?.base;
	if(plan.sync&&(target!==id||sessionHash(normalizedSession(original))!==sessionHash(normalizedSession(source))||
		(shared&&(!local||!matchingBase(local,source,shared))))) {
		return {original,source,local,row:{id,title:original.chat.title,targetId:target,status:'diverged',action:'skip',choices:['skip'],
			reasons:['Session identity, references or accepted history changed.']}};
	}
	const base=shared??(branch && local && matchingBase(local,source,branch.base)?branch.base:undefined);
	const comparison=compareSession(local,source,base,sessionHash);
	const row:SessionReview={id,title:original.chat.title,targetId:target,status:comparison.status,reasons:[...comparison.reasons],action:'skip',choices:['skip']};
	if(ties.length) {
		row.targets=ties;delete row.targetId;
		row.reasons.push('Several compatible branches. Select a target before advancing.');
	} else if(deleted) {
		row.reasons.push('The previously imported session was deleted. Recreate it explicitly.');
		row.choices.push(reserved?'fork':'create');
	} else if(reserved || (branch && local && !base && comparison.status!=='identical' && comparison.status!=='destination-ahead')) {
		row.status='diverged';row.choices.push('fork');
		row.reasons.push('The previous identity is reserved or its shared history has changed.');
	} else if(row.status==='new') {
		row.choices.push('create');row.action='create';
	} else if(row.status==='fast-forward') {
		row.choices.push('advance');
		if(comparison.optIn&&!shared) row.choices.push('fork');else row.action='advance';
	} else if(row.status==='diverged') row.choices.push('fork');
	const selected=plan.options.sessionActions?.[id];
	if(selected) {
		choice(row.choices.includes(selected.action));
		row.action=selected.action;
	}
	if(row.action==='fork') {
		row.targetId=route.fork;
		const fork=mapped(true);
		return {row,original,source:fork,result:fork};
	}
	const result=row.action==='advance'?comparison.merged:row.action==='create'?source:undefined;
	if(row.action==='advance') choice(!!result);
	return {row,original,source,local,result};
}
export function acceptSession(receipt:OriginReceipt,route:SessionRoute,decision:SessionDecision) {
	const {original,source,result,row}=decision;
	if(!result) return;
	const branches=receipt.branches[route.key]??=[];
	const next:Branch={id:result.chat.id,original:sessionReceipt(original,original),base:sessionReceipt(source,result),
		jobs:Object.fromEntries(row.action==='fork'?route.forkJobs!:route.jobs)};
	const index=branches.findIndex(b=>b.id===next.id);
	if(index<0) branches.push(next);else branches[index]=next;
}
