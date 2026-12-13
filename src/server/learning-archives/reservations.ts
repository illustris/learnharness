import {randomBytes,randomUUID} from 'node:crypto';
import type {SessionBundle} from '../../core/learning-archives.ts';
import type {ArchiveGraph} from '../../store/learning-archives/graph.ts';
import type {BundleIndex} from '../../store/learning-archives/bundles.ts';
import {stage,type StagedRecord} from '../../store/learning-archives/records.ts';
import {mappingKey} from './receipts.ts';
import type {GraphContext} from './graph-context.ts';
import {collectReferences} from './remap.ts';
import {flashcardRefs} from './flashcards.ts';
import {sessionHash} from './ancestry.ts';

export interface References {nodes:Set<string>;sources:Set<string>}
export async function references(index:BundleIndex,graph:ArchiveGraph,records:StagedRecord[],validate?:(bundle:SessionBundle)=>void) {
	const refs=new Map<string,References>();
	const plugin=await flashcardRefs(records);
	const nodes=new Set(plugin.nodes),sources=new Set(plugin.sources);
	for(const id of index.chats.keys()) {
		const bundle=await index.load(id);
		validate?.(bundle);
		const ref=collectReferences(bundle,graph);
		refs.set(id,ref);
		for(const item of ref.nodes) nodes.add(item);
		for(const item of ref.sources) sources.add(item);
	}
	return {refs,nodes,sources,plugin};
}
export function graphSources(graph:ArchiveGraph) {
	const ids=new Set([...Object.keys(graph.sources??{}),...Object.keys(graph.organization?.placements??{})]);
	for(const collection of [graph.nodes,graph.chains]) for(const row of collection) for(const point of row.provenance) ids.add(point.chatId);
	for(const collection of [graph.sessions,graph.coverage]) for(const row of collection) ids.add(row.chatId);
	return ids;
}
export function unbound(ctx:GraphContext,kind:'node'|'source',id:string,force=false) {
	const key=mappingKey('unbound:'+kind,id);
	const used=kind==='node'?ctx.reservedNodes:ctx.reservedSources;
	const prior=ctx.receipt.mappings[key]?.id;
	const conflict=force || used.has(id);
	const fresh=kind==='node'?`n_${randomBytes(6).toString('hex')}`:`chat_${randomUUID()}`;
	const target=prior??(conflict?fresh:id);
	ctx.receipt.mappings[key]={id:target};
	used.add(target);
	return target;
}
export async function orphanChanges(ctx:GraphContext,incoming:BundleIndex,local:BundleIndex,dir:string,jobChatIds:Set<string>) {
	const changes:StagedRecord[]=[];
	for(const owner of incoming.orphans) {
		const id=ctx.sources.get(owner)??unbound(ctx,'source',owner);
		ctx.sources.set(owner,id);
		if(local.chats.has(id)) {
			ctx.warnings.push(`Skipped historical jobs for occupied owner ${owner}.`);continue;
		}
		const prior=new Map((await local.orphanJobs(id)).map(job=>[job.id,job]));
		for(const job of await incoming.orphanJobs(owner)) {
			const key=mappingKey('orphan',job.id,job.createdAt);
			let target=ctx.receipt.mappings[key]?.id??job.id;
			if(prior.has(target) && sessionHash(prior.get(target))===sessionHash({...job,id:target,chatId:id}))continue;
			if(local.owners.has(target)) target=`job_${randomUUID()}`;
			ctx.receipt.mappings[key]={id:target};
			ctx.warnings.push(`Preserving historical job ${job.id} without an active session.`);
			changes.push(await stage(dir,'job',target,JSON.stringify({...job,id:target,chatId:id})));
			jobChatIds.add(id);
		}
	}
	return changes;
}
