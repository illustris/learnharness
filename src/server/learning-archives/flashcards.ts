import {isDeepStrictEqual} from 'node:util';
import {CUSTOM_PROVIDER} from '../../core/auth-keys.ts';
import {CLAUDE_CODE_PROVIDER} from '../../core/contracts/claude-code.ts';
import type {ChatSettings} from '../../core/contracts/chat.ts';
import {ArchiveError, stage, valid, type StagedRecord} from '../../store/learning-archives/records.ts';
import {admitPin} from './models.ts';
import {load, type Settings, type State} from './flashcards-data.ts';
import {mergeLibrary} from './flashcards-merge.ts';

function preferences(s:State,warnings:string[],importing:boolean,previous?:Settings) {
	const pin=(settings:Settings):ChatSettings=>({
		...(settings.modelOverride?{model:settings.modelOverride}:{}),
		...(settings.thinkingOverride?{thinkingLevel:settings.thinkingOverride}:{})
	});
	const notices=new Set<string>(), cache=new Map<string,ChatSettings|undefined>();
	function project(settings:Settings,prior?:Settings) {
		if(!settings.modelOverride && !settings.thinkingOverride) return;
		const input=pin(settings), key=JSON.stringify([input,!!prior]);
		if(!cache.has(key)) {
			const messages:string[]=[];
			if(importing) cache.set(key,admitPin(input,messages,prior?pin(prior):undefined));
			else if(input.model?.provider===CUSTOM_PROVIDER.id || input.model?.provider===CLAUDE_CODE_PROVIDER) {
				cache.set(key,undefined); messages.push('A local-only Flashcards model binding was excluded.');
			} else cache.set(key,input);
			for(const message of messages) notices.add(message);
		}
		const admitted=cache.get(key);
		settings.modelOverride=admitted?.model??null;
		if(admitted?.thinkingLevel) settings.thinkingOverride=admitted.thinkingLevel;
		else delete settings.thinkingOverride;
	}
	project(s.settings,previous);
	for(const review of s.reviews) project(review.settings);
	for(const message of notices) warnings.push(message);
}

export async function portableFlashcards(records:StagedRecord[],dir:string,warnings:string[]):Promise<StagedRecord[]> {
	const s=await load(records);
	if(!s) return [];
	preferences(s,warnings,false);
	for(const b of s.batches) for(const c of b.chunks) c.taskId=null;
	return [await stage(dir,'flashcards','',JSON.stringify(s)),...records.filter(r=>r.kind==='flashcard-source' && Object.hasOwn(s.fileSources??{},r.id))];
}

function occupied(s:State) {
	return !!(s.decks.length || s.reviews.length || s.batches.length || s.creationReceipts?.length || s.deletionReceipts?.length);
}
export async function hasFlashcards(records:StagedRecord[]):Promise<boolean> {
	const s=await load(records);
	return !!s && occupied(s);
}

export async function flashcardRefs(records:StagedRecord[]):Promise<{nodes:string[];sources:string[]}> {
	const s=await load(records), nodes=new Set<string>(), sources=new Set<string>();
	if(s) {
		for(const p of Object.values(s.propositions)) if(p.snapshot) {
			nodes.add(p.id);
			for(const pt of p.snapshot.provenance) sources.add(pt.chatId);
		}
		for(const d of s.decks) if(d.sourceId) sources.add(d.sourceId);
		for(const b of s.batches) for(const c of b.chunks) for(const id of c.targetIds??[]) nodes.add(id);
		for(const r of s.reviews) if(r.propositionId.startsWith('n_')) nodes.add(r.propositionId);
		for(const r of s.creationReceipts??[]) if(r.propositionId.startsWith('n_')) nodes.add(r.propositionId);
	}
	return {nodes:[...nodes],sources:[...sources]};
}

export interface FlashcardPlan {
	incoming:StagedRecord[]; local:StagedRecord[]; dir:string; mode:'restore'|'merge'; warnings:string[];
	nodes:Map<string,string>; sources:Map<string,string>; receipt:Record<string,unknown>;
}
export async function planFlashcards(args:FlashcardPlan):Promise<StagedRecord[]> {
	const incoming=await load(args.incoming,true);
	if(!incoming) return [];
	const local=await load(args.local), restore=args.mode==='restore';
	if(restore && local && occupied(local)) throw new ArchiveError(409,'workspace_not_empty','Use merge for an existing Flashcards library.');
	preferences(incoming,args.warnings,true,local?.settings);
	const base=local && !restore?local:undefined;
	const out:State=base??{version:1,revision:incoming.revision,settings:incoming.settings,decks:[],propositions:{},reviews:[],batches:[]};
	const before=base?JSON.stringify(base):undefined;
	const receipt={...args.receipt};
	const files=mergeLibrary({...args,receipt},incoming,out);
	if(!base) {
		if(incoming.fileSources) out.fileSources??={};
		if(incoming.creationReceipts) out.creationReceipts??=[];
		if(incoming.deletionReceipts) out.deletionReceipts??=[];
	}
	if(before===JSON.stringify(out) || (!base && local && isDeepStrictEqual(out,local))) return [];
	if(base) valid(Number.isSafeInteger(++out.revision));
	const root=await stage(args.dir,'flashcards','',JSON.stringify(out));
	// Validate the assembled graph, including every reused upload, before publication.
	const assets=args.local.filter(r=>r.kind==='flashcard-source' && Object.hasOwn(out.fileSources??{},r.id));
	await load([root,...assets,...files]);
	Object.assign(args.receipt,receipt);
	return [root,...files];
}
