import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test,{after} from 'node:test';
import type {State} from '../src/server/learning-archives/flashcards-data.ts';
import type {FlashcardPlan} from '../src/server/learning-archives/flashcards.ts';

const dir=mkdtempSync(join(tmpdir(),'lh-flashcards-'));
process.env.LH_DATA_DIR=dir;
process.env.LH_AUTH_FILE=join(dir,'auth.json');
writeFileSync(process.env.LH_AUTH_FILE,'{}');
after(()=>rmSync(dir,{recursive:true,force:true}));
const {digest,stage,text}=await import('../src/store/learning-archives/records.ts');
// Load the server only after the temporary config paths are installed.
const {json}=await import('../src/store/learning-archives/json.ts');
const {portableFlashcards,planFlashcards,hasFlashcards,flashcardRefs}=await import('../src/server/learning-archives/flashcards.ts');
const settings:State['settings']={retention:0.9,learningSteps:[1,10],relearningSteps:[10],dayStart:4,fuzz:false,chunkBudget:4000,modelOverride:null};
const deck=randomUUID(), cue=randomUUID(), id='n_first';
const schedule={due:100,stability:0,difficulty:0,elapsed_days:0,scheduled_days:0,reps:0,lapses:0,learning_steps:0,state:0,last_review:null};
function state():State {
	return {version:1,revision:8,settings:{...settings},decks:[{id:deck,name:'Deck',sourceId:'chat_one',newLimit:20,propositionIds:[id]}],batches:[],reviews:[],
		propositions:{[id]:{id,origin:'graph',name:'First',statement:'A fact',snapshot:{id,name:'First',statement:'A fact',aliases:[],createdAt:'2025-01-01',provenance:[{chatId:'chat_one',messageId:'m'}]},
			cues:[{id:cue,question:'Q?',answer:'A',latestRating:null}],schedule:{...schedule},firstReviewedAt:null,learningCueId:null,version:1}}};
}
function rate(s:State,at:number) {
	const p=s.propositions[id]!, before=p.schedule;
	p.schedule={...before,state:1,difficulty:5,stability:1,due:at+60000,last_review:at,reps:before.reps+1};
	p.firstReviewedAt??=at; p.learningCueId=cue; p.version++;
	Object.assign(p.cues[0]!,{latestRating:1,lastReviewedAt:at});
	s.reviews.push({id:randomUUID(),ticketId:randomUUID(),requestId:randomUUID(),at,propositionId:id,cueId:cue,before,after:p.schedule,rating:1,settings:{...settings},introduced:!before.reps,deckIds:before.reps?[]:[deck]});
}
async function plan(s:State):Promise<FlashcardPlan> {
	return {dir,mode:'merge',nodes:new Map(),sources:new Map(),warnings:[],receipt:{},local:[],incoming:[await stage(dir,'flashcards','',JSON.stringify(s))]};
}

test('export migrates deleted cues, keeps historical references and strips worker handles only in the copy',async()=>{
	const s=state(); rate(s,300);
	const c=s.propositions[id]!.cues[0]!;
	c.deleted=true; c.creation={requestId:'created',hash:digest('created')};
	s.reviews[0]!.question='old question';
	s.batches.push({id:randomUUID(),requestId:'batch',preflightId:randomUUID(),status:'completed',cancelRequested:false,createdAt:1,
		chunks:[{id:randomUUID(),requestId:randomUUID(),taskId:'worker',status:'applied',added:1,targetIds:['n_gone']}]});
	const {incoming}=await plan(s);
	const result=await portableFlashcards(incoming,dir,[]), portable=await json<State>(result[0]!);
	assert.deepEqual(portable.propositions,{}); assert.deepEqual(portable.decks[0]!.propositionIds,[]);
	assert.equal(portable.reviews[0]!.question,undefined); assert.equal(portable.creationReceipts![0]!.cueId,cue);
	assert.equal(portable.batches[0]!.chunks[0]!.taskId,null);
	assert.deepEqual(await json(incoming[0]!),s);
	assert.deepEqual(new Set((await flashcardRefs(result)).nodes),new Set(['n_gone',id]));
	assert.equal(await hasFlashcards(result),true);
});

test('restore preserves revision and rewrites graph, provenance, pins and review references together',async()=>{
	const s=state(); rate(s,500);
	const args=await plan(s); args.mode='restore'; args.nodes.set(id,'n_new'); args.sources.set('chat_one','chat_two');
	const restored=await json<State>((await planFlashcards(args))[0]!);
	assert.equal(restored.revision,8); assert.equal(restored.propositions[id],undefined);
	const p=restored.propositions.n_new!;
	assert.equal(p.snapshot!.id,'n_new'); assert.equal(p.snapshot!.provenance[0]!.chatId,'chat_two');
	assert.equal(p.learningCueId,cue); assert.deepEqual(p.schedule,s.propositions[id]!.schedule);
	assert.deepEqual(restored.decks[0]!.propositionIds,['n_new']); assert.equal(restored.decks[0]!.sourceId,'chat_two');
	assert.equal(restored.reviews[0]!.propositionId,'n_new');
});

test('divergent reviews fork once, preserve the common introduction and advance that copy only',async()=>{
	const s=state(); rate(s,200);
	const local=structuredClone(s); rate(local,300); rate(s,400);
	const args=await plan(s); args.local=(await plan(local)).incoming;
	args.local=await planFlashcards(args);
	const merged=await json<State>(args.local[0]!);
	const copy=Object.values(merged.propositions).find(p=>p.origin==='manual')!;
	assert.match(copy.name,/\(imported copy\)$/); assert.notEqual(copy.learningCueId,cue);
	assert.equal(copy.learningCueId,copy.cues[0]!.id); assert.deepEqual(merged.propositions[id],local.propositions[id]);
	assert.deepEqual(merged.reviews.map(r=>r.at),[200,300,400]); assert.equal(merged.reviews[2]!.propositionId,copy.id);
	assert.equal(merged.revision,9); assert.deepEqual(await planFlashcards(args),[]);
	const previous=args.incoming;
	rate(s,600); args.incoming=(await plan(s)).incoming; args.local=await planFlashcards(args);
	const advanced=await json<State>(args.local[0]!);
	assert.equal(advanced.propositions[copy.id]!.schedule.last_review,600);
	assert.deepEqual(advanced.reviews.map(r=>r.at),[200,300,400,600]);
	assert.equal(advanced.revision,10); args.incoming=previous;
	assert.deepEqual(await planFlashcards(args),[]);
});

test('saved Markdown is exact, owned, fingerprint-checked, and reused across source and deck ID changes',async()=>{
	const markdown='## Notes\r\n\u03bb\n', name='notes.md', source=randomUUID(), localSource=randomUUID(), localDeck=randomUUID();
	async function uploaded(key:string,d:string) {
		const s=state(); s.decks=[{id:d,name,newLimit:20,propositionIds:[]}]; s.propositions={};
		s.fileSources={[key]:{id:key,name,deckId:d,deckName:name,newLimit:20,fingerprint:digest(JSON.stringify([name,markdown]))}};
		const args=await plan(s); args.incoming.push(await stage(dir,'flashcard-source',key,markdown)); return args;
	}
	const args=await uploaded(source,deck), orphan=await stage(dir,'flashcard-source',randomUUID(),'unrelated');
	const portable=await portableFlashcards([...args.incoming,orphan],dir,[]);
	assert.deepEqual(portable.map(r=>r.id),['',source]); assert.equal(await text(portable[1]!),markdown);
	args.local=(await uploaded(localSource,localDeck)).incoming;
	assert.deepEqual(await planFlashcards(args),[]);
	await assert.rejects(planFlashcards({...args,incoming:[...args.incoming,orphan]}),{status:422});
	args.incoming[1]=await stage(dir,'flashcard-source',source,markdown.trim());
	await assert.rejects(planFlashcards(args),{status:422});
});

test('rejects unsafe or inconsistent native state and unresolved operations',async()=>{
	for(const mutate of [
		(s:State)=>{s.settings.learningSteps=[5,5];},
		(s:State)=>{s.decks[0]!.propositionIds.push(id);},
		(s:State)=>{s.propositions[id]!.learningCueId=randomUUID();},
		(s:State)=>{s.propositions[id]!.schedule.due=-1;},
		(s:State)=>{s.pendingSourceRemovals=[randomUUID()];},
		(s:State)=>{s.batches.push({id:randomUUID(),requestId:'run',preflightId:randomUUID(),status:'running',cancelRequested:false,createdAt:100,chunks:[]});},
		(s:State)=>{rate(s,200); s.reviews[0]!.settings.dayStart=25;},
	]) {
		const s=state(); mutate(s);
		await assert.rejects(planFlashcards(await plan(s)),{status:422});
	}
	const s=state(); s.pendingSourceRemovals=[randomUUID()];
	await assert.rejects(portableFlashcards((await plan(s)).incoming,dir,[]),{status:409});
});

test('local edits after a receipt prevent schedule advancement over the edited target',async()=>{
	const s=state(); rate(s,200);
	const args=await plan(s);
	const imported=await json<State>((await planFlashcards(args))[0]!);
	imported.propositions[id]!.cues[0]!.answer='Local edit';
	imported.propositions[id]!.version++;
	args.local=(await plan(imported)).incoming;
	rate(s,300); args.incoming=(await plan(s)).incoming;
	args.local=await planFlashcards(args);
	const merged=await json<State>(args.local[0]!);
	assert.deepEqual(merged.propositions[id],imported.propositions[id]);
	const copy=Object.values(merged.propositions).find(p=>p.origin==='manual')!;
	assert.equal(copy.cues[0]!.answer,'A');
	assert.deepEqual(merged.reviews.map(r=>r.propositionId),[id,copy.id]);
	assert.deepEqual(await planFlashcards(args),[]);
});
