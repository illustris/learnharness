import {randomUUID} from 'node:crypto';
import {deriveView,getGraph} from '../../core/graph.ts';
import type {ArchiveReport,ArchiveSelection,SessionBundle} from '../../core/learning-archives.ts';
import type {Inventory} from '../../store/learning-archives/inventory.ts';
import {readGraph,stageGraph} from '../../store/learning-archives/graph.ts';
import {stageNative} from './native.ts';
import {portableChatSettings} from './models.ts';
import {collectReferences,remapBundle} from './remap.ts';
import {sliceGraph} from './closure.ts';
import {exportCustomizations} from './customizations.ts';
import {exclusions,snapshot} from './manifest.ts';

export async function prepareExport(inventory:Inventory,selection:ArchiveSelection,dir:string,portable:(bundle:SessionBundle)=>SessionBundle) {
	const warnings:string[]=[];
	const report:ArchiveReport={counts:{},warnings,dependencies:[],omissions:exclusions};
	const source=inventory.records,graph=await readGraph(source);
	deriveView(getGraph({readNodes:()=>graph.nodes,readChains:()=>graph.chains}));
	const references=new Set<string>();
	const records=await stageNative({dir,source,report,project:raw=>{
		const bundle=portable(raw);
		bundle.chat=portableChatSettings(bundle.chat,warnings);
		if(selection.scope==='workspace')return bundle;
		for(const id of collectReferences(bundle,graph).nodes) references.add(id);
		return remapBundle(bundle,{graph,nodes:new Map(),sources:new Map(),jobs:new Map(),messages:new Map(),warnings});
	}});
	if(selection.scope==='sessions') {
		const sliced=sliceGraph(graph,new Set(selection.chatIds),references,warnings);
		report.dependencies=sliced.dependencies;
		records.push(...await stageGraph(sliced.graph,dir));
		report.counts.propositions=sliced.graph.nodes.length;
		warnings.push('Selected messages can include private tool results, paths, copied text and citations. Selection is not redaction.');
	} else {
		records.push(...source.filter(r=>['nodes','chains','sessions','coverage','sources','organization','positions','render','graph-format'].includes(r.kind)));
		records.push(...await exportCustomizations(source,dir,warnings));
		report.counts.propositions=graph.nodes.length;
	}
	for(const r of records) report.counts[r.kind]=(report.counts[r.kind]??0)+1;
	report.warnings=[...new Set(warnings)];
	// A preview's provisional UUID is never installed; only an actual download initializes origin.
	return {snapshot:snapshot(selection.scope,randomUUID(),records),report};
}
