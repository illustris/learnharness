import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {deriveView,getGraph} from '../../core/graph.ts';
import {coverageOf} from '../../core/coverage.ts';
import type {CoverageEntry} from '../../core/contracts/graph.ts';
import type {ImportOptions,ImportResult,ImportReview,SessionBundle,SessionReceipt} from '../../core/learning-archives.ts';
import {bundleIndex} from '../../store/learning-archives/bundles.ts';
import {validateChat} from '../../store/learning-archives/chat.ts';
import {portableJobs} from '../../store/learning-archives/jobs.ts';
import {readGraph,stageGraph,validateGraph,type ArchiveGraph} from '../../store/learning-archives/graph.ts';
import {stage,valid,type StagedRecord,type PortableSnapshot} from '../../store/learning-archives/records.ts';
import type {Inventory} from '../../store/learning-archives/inventory.ts';
import {receiptBook} from './receipts.ts';
import {acceptSession,classify,reserveSessions,type SessionPlanning,type SessionRoute} from './sessions.ts';
import type {GraphContext} from './graph-context.ts';
import {graphSources,references,unbound,orphanChanges} from './reservations.ts';
import {choice} from './selection.ts';
import {planSources,mergeNotes} from './notes.ts';
import {sliceGraph,validateClosure} from './closure.ts';
import {planNodes,mergeEvidence} from './evidence.ts';
import {remapBundle} from './remap.ts';
import {coverageIndex,mapCoverage} from './coverage.ts';
import {planCustomizations} from './customizations.ts';
import {hasFlashcards} from './flashcards.ts';
import {modelPolicyHash,policyTrace,type ArchivePolicy} from './models.ts';

export interface HistoryPolicy {
	sync?:{base?:SessionReceipt};
	portable(bundle:SessionBundle):SessionBundle;
	validate(bundle:SessionBundle):void;
	install(result:SessionBundle,previous?:SessionBundle):{bundle:SessionBundle;held:boolean};
}
export interface ImportPlan {
	review:ImportReview; result:ImportResult; changes:StagedRecord[];receipts?:string;
	/** Destination owners of staged jobs, including orphan history. */
	jobChatIds:Set<string>;
	sections:string[]; policy:ArchivePolicy; destinationHash:string;
}
export async function planImport(snapshot:PortableSnapshot,inventory:Inventory,options:ImportOptions,dir:string,history:HistoryPolicy):Promise<ImportPlan> {
	const policy:ArchivePolicy={hash:modelPolicyHash(),decisions:[]};
	return policyTrace.run(policy,async()=>{
		const warnings:string[]=[],{originId,scope,omissions}=snapshot.manifest;
		const full=scope==='workspace',omit=options.graph==='omit';
		choice(full || !options.enablePrompts);
		const {book,origin}=receiptBook(inventory.receipts,originId);
		const local=await bundleIndex(inventory.records,true,warnings),incoming=await bundleIndex(snapshot.records,false,warnings);
		const graph=await readGraph(snapshot.records),dest=await readGraph(inventory.records);
		const srcRefs=await references(incoming,graph,snapshot.records,history.validate);
		const dstRefs=await references(local,dest,inventory.records);
		valid(![...incoming.chats.keys()].some(id=>id.startsWith('src_')||id.startsWith('job_')));
		if(!full) {
			valid(!incoming.orphans.length);
			validateClosure(graph,new Set(incoming.chats.keys()),srcRefs.nodes);
		}
		const canRestore=full && !local.chats.size && !local.owners.size && !dest.nodes.length && !dest.chains.length && !dest.coverage.length && !dest.sessions.length && !Object.keys(dest.sources??{}).length && !dest.organization?.folders.length && !Object.keys(dest.organization?.placements??{}).length && !await hasFlashcards(inventory.records);
		const mode=options.mode??(canRestore&&!omit?'restore':'merge');
		choice(mode==='merge'||(canRestore&&!omit&&!options.links?.length));
		const reserved=new Set([...graphSources(dest),...local.chats.keys(),...local.orphans,...dstRefs.sources]);
		const plan:SessionPlanning={local,incoming,options,receipt:origin,reserved,warnings,portable:history.portable,sync:history.sync};
		const routes=await reserveSessions(plan);
		const ctx:GraphContext={originId,mode,local:dest,incoming:graph,receipt:origin,warnings,links:options.links??[],reservedSources:reserved,
			reservedNodes:new Set([...dstRefs.nodes,...dest.nodes.map(n=>n.id),...Object.keys(dest.positions?.positions??{})]),nodes:new Map(),sources:new Map(),messages:new Map()};
		if(history.sync) {
			valid(!full&&incoming.chats.size===1);
			ctx.syncChatId=incoming.chats.keys().next().value;
		}
		for(const route of routes.values()) ctx.sources.set(route.id,route.fork??route.target);
		const nodeIds=new Set(graph.nodes.map(n=>n.id));
		for(const id of srcRefs.nodes) if(omit||!nodeIds.has(id)) {
			ctx.nodes.set(id,unbound(ctx,'node',id));warnings.push(`Unbound historical graph reference: ${id}.`);
		}
		const nodes=omit?[]:planNodes(ctx);
		if(!omit) planSources(ctx);
		// Synced sessions keep their IDs, so a reference to another session is the same on both sides.
		for(const id of srcRefs.sources) if(!ctx.sources.has(id))ctx.sources.set(id,history.sync?id:unbound(ctx,'source',id));
		if(omit) warnings.push('Graph evidence, coverage and workspace preferences are omitted. References may be unbound.');
		const selected=new Set<string>(),required=new Set<string>();
		const sessions:ImportReview['sessions']=[],changes:StagedRecord[]=[],uncovered:string[]=[],sessionIds:string[]=[];
		const jobChatIds=new Set<string>();
		const coverage:CoverageEntry[]=[],rows=coverageIndex(graph.coverage),existing=coverageIndex(dest.coverage);
		function decide(route:SessionRoute) {
			return classify(plan,route,(bundle,fork)=>{
				const messages=new Map<string,string>();
				ctx.messages.set(route.id,messages);
				const sources=new Map(ctx.sources);sources.set(route.id,fork?route.fork!:route.target);
				return remapBundle(bundle,{graph,nodes:ctx.nodes,sources,messages,jobs:fork?route.forkJobs!:route.jobs,warnings});
			});
		}
		// Excluding a branch can change citations in another. Reclassify after reserving missing owners.
		const excluded=new Set<string>();
		function keepGraph(row:ImportReview['sessions'][number]) {
			return row.status==='identical'||(history.sync&&row.status==='destination-ahead'&&row.targetId===row.id);
		}
		for(const route of routes.values()) {
			const {row}=await decide(route);
			if(row.action==='skip' && (!keepGraph(row)||options.sessionActions?.[route.id]?.action==='skip')) {
				excluded.add(route.id);
				ctx.sources.set(route.id,unbound(ctx,'source',route.id,true));
			}
		}
		for(const route of routes.values()) {
			const decision=await decide(route),{row,original,result,source}=decision;
			sessions.push(row);
			if(!result && (!keepGraph(row)||excluded.has(route.id))) continue;
			selected.add(route.id);
			for(const id of srcRefs.refs.get(route.id)!.nodes)required.add(id);
			const target=result??(history.sync&&decision.local?decision.local:source);
			const mapped=omit?[]:mapCoverage(rows.get(route.id)??[],original.chat,target.chat);
			coverage.push(...mapped);
			if(!result) continue;
			validateChat(result.chat,result.chat.id,warnings);
			portableJobs(result.chat,result.jobs,warnings);
			const previous=decision.local?await local.load(result.chat.id):undefined;
			const {bundle,held}=history.install(result,previous);
			row.held=held;
			changes.push(await stage(dir,'chat',bundle.chat.id,JSON.stringify(bundle.chat)));
			for(const job of bundle.jobs) if(!previous?.jobs.some(j=>isDeepStrictEqual(j,job))) {
				changes.push(await stage(dir,'job',job.id,JSON.stringify(job)));
				jobChatIds.add(job.chatId);
			}
			sessionIds.push(bundle.chat.id);
			if(bundle.chat.kind!=='practice' && coverageOf(bundle.chat.messages,[...existing.get(bundle.chat.id)??[],...mapped],bundle.chat.id).uncovered.length)uncovered.push(bundle.chat.id);
			acceptSession(origin,route,decision);
		}
		if(mode==='restore')choice(selected.size===incoming.chats.size);
		const review:ImportReview={previewId:randomUUID(),mode,canRestore,canApply:true,counts:{},warnings,omissions,sessions,nodes,
			destinations:getGraph({readNodes:()=>dest.nodes,readChains:()=>dest.chains}).nodes.map(({name,id,statement})=>({name,id,statement})),dependencies:[],prompts:[]};
		if(!omit) {
			if(full) {
				for(const id of graphSources(graph)) if(!incoming.chats.has(id) && !ctx.deletedSources?.has(id))selected.add(id);
				for(const id of srcRefs.plugin.nodes)required.add(id);
				changes.push(...await orphanChanges(ctx,incoming,local,dir,jobChatIds));
			}
			const slice=sliceGraph(graph,selected,required,warnings,full);
			review.dependencies=slice.dependencies;
			ctx.incoming=mode==='restore'?graph:slice.graph;
			const kept=new Set(ctx.incoming.nodes.map(n=>n.id));
			review.nodes=nodes.filter(n=>kept.has(n.id));
			const merged:ArchiveGraph=mode==='restore'?{...graph,render:graph.render??dest.render,positions:graph.positions??dest.positions}:
				{...dest,...mergeEvidence(ctx),...mergeNotes(ctx),coverage:[...dest.coverage],render:dest.render??ctx.incoming.render,'graph-format':dest['graph-format']??ctx.incoming['graph-format']};
			if(mode==='merge') {
				const keys=new Set(dest.coverage.map(r=>`${r.chatId}:${r.fp}`));
				for(const row of coverage) {
					const key=`${row.chatId}:${row.fp}`;
					if(!keys.has(key)) {merged.coverage.push(row);keys.add(key);}
				}
			}
			validateGraph(merged);
			deriveView(getGraph({readNodes:()=>merged.nodes,readChains:()=>merged.chains}));
			for(const record of await stageGraph(merged,dir)) {
				const key=record.kind as keyof ArchiveGraph;
				if(!isDeepStrictEqual(merged[key],dest[key])) changes.push(record);
			}
		}
		let sections:string[]=[];
		if(full) {
			const custom=await planCustomizations({incoming:snapshot.records,local:inventory.records,dir,mode,enablePrompts:!!options.enablePrompts,warnings,nodes:ctx.nodes,sources:ctx.sources,receipt:origin.flashcards});
			if(!omit) {changes.push(...custom.changes);sections=custom.sections;review.prompts=custom.prompts;}
		}
		for(const change of changes) review.counts[change.kind]=(review.counts[change.kind]??0)+1;
		review.counts.paused=sessions.filter(s=>s.held).length;
		review.counts.sessionsTotal=sessions.length;review.counts.nodesTotal=review.nodes.length;
		review.warnings=[...new Set(warnings)];
		const result={counts:review.counts,warnings:review.warnings,sessionIds,uncovered};
		return {review,result,changes,jobChatIds,sections,policy,destinationHash:inventory.hash,receipts:changes.length?JSON.stringify(book):undefined};
	});
}
