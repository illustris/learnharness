import type {ChatSettings} from '../../core/contracts/chat.ts';
import type {GraphNode} from '../../core/contracts/graph.ts';
import {isGraphNode} from '../../store/graph-guards.ts';
import {exact, json, object} from '../../store/learning-archives/json.ts';
import {ArchiveError, bound, digest, fileId, MiB, text, uuid, valid, type StagedRecord} from '../../store/learning-archives/records.ts';

export interface Settings {
	retention:number; learningSteps:number[]; relearningSteps:number[]; dayStart:number; fuzz:false; chunkBudget:number;
	modelOverride:NonNullable<ChatSettings['model']>|null; thinkingOverride?:ChatSettings['thinkingLevel'];
}
interface Schedule {
	due:number; stability:number; difficulty:number; elapsed_days:number; scheduled_days:number; reps:number;
	lapses:number; learning_steps:number; state:number; last_review:number|null; dueDay?:string;
}
interface Retry {requestId:string; hash:string}
interface Creation extends Retry {propositionId:string; cueId:string}
interface Cue {
	id:string; question:string; answer:string; latestRating:number|null; lastReviewedAt?:number; deleted?:boolean; creation?:Retry;
}
export interface Card {
	id:string; origin?:'file'|'manual'|'graph'; sourceId?:string; name:string; statement:string; snapshot?:GraphNode;
	cues:Cue[]; schedule:Schedule; firstReviewedAt:number|null; learningCueId:string|null; version:number;
}
export interface Deck {id:string; name:string; sourceId?:string; newLimit:number; propositionIds:string[]}
interface Source {id:string; name:string; fingerprint:string; deckId:string; deckName:string; newLimit:number}
export interface Review {
	id:string; requestId:string; ticketId:string; propositionId:string; cueId:string; rating:number; at:number;
	before:Schedule; after:Schedule; introduced:boolean; deckIds:string[]; settings:Settings; question?:string; answer?:string;
}
interface Chunk {
	id:string; requestId:string; start?:number; end?:number; targetIds?:string[]; status:string; taskId:string|null; added:number; error?:string;
}
export interface Batch {
	id:string; kind?:'file'|'graph'; requestId:string; preflightId:string; status:string; cancelRequested:boolean; createdAt:number;
	sourceId?:string; deckId?:string; name?:string; chunks:Chunk[];
}
export interface State {
	version:1; revision:number; settings:Settings; decks:Deck[]; propositions:Record<string,Card>; reviews:Review[]; batches:Batch[];
	fileSources?:Record<string,Source>; pendingSourceRemovals?:string[]; creationReceipts?:Creation[]; deletionReceipts?:Retry[];
}
const fields = (v:unknown, names:string) => {exact(v,names.split(' '));};
const nonblank = (v:unknown) => typeof v==='string' && !!v.trim();
const uid = (v:string) => typeof v==='string' && uuid.test(v);
const source = (v:string) => typeof v==='string' && fileId.test(v) && !v.startsWith('job_') && !Object.hasOwn(Object.prototype,v) && v!=='prototype';
const node = (v:string) => source(v) && v.startsWith('n_') && v.length>2;
const target = (v:string) => node(v) || (typeof v==='string' && /^(manual|file):/.test(v) && uid(v.slice(v.indexOf(':')+1)));
const count = (v:number) => Number.isSafeInteger(v) && v>=0;
const time = (v:number) => count(v) && v<=8640000000000000;
const rating = (v:number) => [1,2,3,4].includes(v);
const hash = (v:string) => typeof v==='string' && /^[a-f0-9]{64}$/.test(v);
function unique(seen:Set<string>,id:string,check:(id:string)=>boolean=uid) {
	valid(check(id) && !seen.has(id));
	seen.add(id);
}
function ids(values:string[],check:(id:string)=>boolean=uid) {
	valid(Array.isArray(values) && values.every(check) && new Set(values).size===values.length);
}
function settings(s:Settings) {
	fields(s,'retention learningSteps relearningSteps dayStart fuzz chunkBudget modelOverride thinkingOverride');
	valid(Number.isFinite(s.retention) && s.retention>=0.7 && s.retention<=0.99 && s.fuzz===false);
	for(const steps of [s.learningSteps,s.relearningSteps]) {
		valid(Array.isArray(steps) && steps.length && steps.every((v,i)=>count(v) && v>(steps[i-1]??0) && v<1440));
	}
	valid(count(s.dayStart) && s.dayStart<24 && count(s.chunkBudget) && s.chunkBudget>0);
	if(s.modelOverride!==null) {
		fields(s.modelOverride,'provider id');
		valid(nonblank(s.modelOverride.provider) && nonblank(s.modelOverride.id));
	}
	valid(s.thinkingOverride===undefined || ['off','minimal','low','medium','high','xhigh','max'].includes(s.thinkingOverride));
}
function schedule(s:Schedule) {
	fields(s,'due stability difficulty elapsed_days scheduled_days reps lapses learning_steps state last_review dueDay');
	valid(time(s.due) && [0,1,2,3].includes(s.state) && [s.elapsed_days,s.scheduled_days,s.reps,s.lapses,s.learning_steps].every(count));
	valid(s.lapses<=s.reps && s.scheduled_days<=36500 && s.learning_steps<1440);
	if(!s.state) valid(s.last_review===null && s.stability===0 && s.difficulty===0 && !s.reps && !s.elapsed_days && !s.learning_steps && !s.scheduled_days);
	else {
		valid(s.last_review!==null && time(s.last_review) && s.reps>0 && s.due>=s.last_review);
		valid(Number.isFinite(s.stability) && s.stability>0 && s.stability<=36500 && Number.isFinite(s.difficulty) && s.difficulty>=1 && s.difficulty<=10);
		valid(s.state===2 ? s.scheduled_days>0 && s.learning_steps===0 : !s.scheduled_days);
	}
	if(s.dueDay!==undefined) {
		valid(s.state===2 && typeof s.dueDay==='string' && /^\d{4}-\d\d-\d\d$/.test(s.dueDay) && Number.isFinite(Date.parse(s.dueDay)) && new Date(s.dueDay).toISOString().startsWith(s.dueDay));
	}
}
function busy(incoming:boolean) {
	valid(!incoming,'Unfinished Flashcards operation in archive.');
	throw new ArchiveError(409,'workspace_busy','Finish Flashcards generation and saved-file cleanup first.');
}
function batches(state:State,lengths:Map<string,number>,incoming:boolean) {
	const seen=new Set<string>(), requests=new Set<string>();
	for(const b of state.batches) {
		fields(b,'id kind requestId preflightId status cancelRequested createdAt sourceId deckId name chunks');
		unique(seen,b.id); unique(requests,b.requestId,nonblank);
		if(['running','cancelling'].includes(b.status)) busy(incoming);
		valid(uid(b.preflightId) && time(b.createdAt) && typeof b.cancelRequested==='boolean' && Array.isArray(b.chunks) && b.chunks.length);
		if(b.kind==='file') {
			valid(b.sourceId && uid(b.sourceId) && b.deckId && uid(b.deckId) && nonblank(b.name));
			const owner=state.fileSources?.[b.sourceId];
			valid(!owner || (owner.deckId===b.deckId && owner.name===b.name));
		} else valid((b.kind===undefined || b.kind==='graph') && b.sourceId===undefined && b.deckId===undefined && b.name===undefined);
		for(const c of b.chunks) {
			fields(c,'id requestId status taskId added error start end targetIds');
			unique(seen,c.id); unique(requests,c.requestId);
			if(['pending','queued','running','saving'].includes(c.status)) busy(incoming);
			valid(['applied','failed','cancelled','interrupted'].includes(c.status) && count(c.added) && (c.status==='applied' || !c.added));
			valid((c.taskId===null || nonblank(c.taskId)) && (c.error===undefined || typeof c.error==='string'));
			if(incoming) c.taskId=null;
			if(b.kind==='file') valid(c.targetIds===undefined && c.start!==undefined && c.end!==undefined && count(c.start) && count(c.end) && c.start<c.end && c.end<=(lengths.get(b.sourceId!)??2*MiB));
			else {
				valid(c.start===undefined && c.end===undefined && c.targetIds);
				ids(c.targetIds,node); valid(c.targetIds.length);
			}
		}
		valid(b.status===(b.cancelRequested?'cancelled':b.chunks.every(c=>c.status==='applied')?'completed':b.chunks.every(c=>c.status==='interrupted')?'interrupted':'partial'));
	}
}

// Reproduce store.cjs migration on the parsed copy. Never open a plugin store:
// even an inspection would otherwise write to the learner's workspace.
function library(s:State) {
	const owners=new Map<string,string>(), decks=new Set<string>(), members=new Set<string>();
	const removed=new Set<string>(), creations=new Map<string,Creation>();
	function bind(cue:string,id:string) {
		valid(uid(cue) && target(id) && (!owners.has(cue) || owners.get(cue)===id));
		owners.set(cue,id);
	}
	for(const r of s.creationReceipts??[]) {
		fields(r,'requestId hash propositionId cueId');
		valid(nonblank(r.requestId) && hash(r.hash) && !creations.has(r.requestId));
		bind(r.cueId,r.propositionId); creations.set(r.requestId,r);
	}
	const deletions=new Set<string>();
	for(const r of s.deletionReceipts??[]) {
		fields(r,'requestId hash'); unique(deletions,r.requestId,nonblank); valid(hash(r.hash));
	}
	const cues=new Set<string>();
	for(const [id,p] of Object.entries(s.propositions)) {
		fields(p,'id origin sourceId name statement snapshot cues schedule firstReviewedAt learningCueId version');
		valid(id===p.id && target(id) && nonblank(p.name) && typeof p.statement==='string' && count(p.version) && Array.isArray(p.cues));
		if(node(id)) {
			valid((p.origin===undefined || p.origin==='graph') && p.sourceId===undefined && isGraphNode(p.snapshot));
			fields(p.snapshot,'id name statement aliases createdAt provenance');
			valid(p.snapshot.id===id && nonblank(p.statement) && Number.isFinite(Date.parse(p.snapshot.createdAt)));
			for(const pt of p.snapshot.provenance) {
				fields(pt,'chatId messageId'); valid(source(pt.chatId) && (!pt.chatId.startsWith('src_') || pt.messageId===''));
			}
		} else {
			valid(p.snapshot===undefined && (p.origin==='file' || p.origin==='manual') && id.startsWith(p.origin+':'));
			// A fact moved to another deck can outlive its upload.
			valid(p.origin==='file'?p.sourceId && uid(p.sourceId) && nonblank(p.statement):p.sourceId===undefined);
		}
		schedule(p.schedule);
		valid(p.schedule.state===0?p.firstReviewedAt===null:p.firstReviewedAt!==null && time(p.firstReviewedAt));
		for(const c of p.cues) {
			fields(c,'id question answer latestRating lastReviewedAt deleted creation');
			unique(cues,c.id); bind(c.id,id);
			valid(nonblank(c.question) && nonblank(c.answer) && (c.deleted===undefined || typeof c.deleted==='boolean'));
			valid(c.latestRating===null?c.lastReviewedAt===undefined:rating(c.latestRating) && c.lastReviewedAt!==undefined && time(c.lastReviewedAt));
			if(c.creation!==undefined) {
				fields(c.creation,'requestId hash');
				const {requestId,hash:h}=c.creation, prior=creations.get(requestId);
				valid(nonblank(requestId) && hash(h) && (!prior || (prior.hash===h && prior.cueId===c.id && prior.propositionId===id)));
				creations.set(requestId,{requestId,hash:h,cueId:c.id,propositionId:id}); delete c.creation;
			}
		}
		valid(p.learningCueId===null || ([1,3].includes(p.schedule.state) && p.cues.some(c=>c.id===p.learningCueId)));
		const active=p.cues.filter(c=>!c.deleted);
		if(!active.length) {delete s.propositions[id]; removed.add(id);}
		else if(active.length!==p.cues.length) {
			p.cues=active; valid(count(++p.version));
			if(!active.some(c=>c.id===p.learningCueId)) p.learningCueId=null;
		}
	}
	if(creations.size) s.creationReceipts=[...creations.values()];
	for(const d of s.decks) {
		fields(d,'id name sourceId newLimit propositionIds'); unique(decks,d.id);
		valid(nonblank(d.name) && count(d.newLimit) && (d.sourceId===undefined || source(d.sourceId)));
		ids(d.propositionIds,target);
		d.propositionIds=d.propositionIds.filter(id=>!removed.has(id));
		for(const id of d.propositionIds) {valid(Object.hasOwn(s.propositions,id)); members.add(id);}
	}
	valid(Object.keys(s.propositions).every(id=>members.has(id)));
	const reviews=new Set<string>(), requests=new Set<string>(), tickets=new Set<string>();
	for(const r of s.reviews) {
		fields(r,'id requestId ticketId propositionId cueId rating at before after introduced deckIds settings question answer');
		unique(reviews,r.id); unique(requests,r.requestId,nonblank); unique(tickets,r.ticketId); bind(r.cueId,r.propositionId);
		valid(rating(r.rating) && time(r.at)); schedule(r.before); schedule(r.after); settings(r.settings); ids(r.deckIds);
		valid(r.after.last_review===r.at && r.after.reps===r.before.reps+1 && r.introduced===(r.before.state===0) && r.introduced===(r.deckIds.length>0));
		valid((r.question===undefined || typeof r.question==='string') && (r.answer===undefined || typeof r.answer==='string'));
		delete r.question; delete r.answer;
	}
}

export async function load(records:StagedRecord[],incoming=false) {
	const roots=records.filter(r=>r.kind==='flashcards'), files=new Map<string,StagedRecord>();
	for(const r of records) if(r.kind==='flashcard-source') {
		valid(uid(r.id) && !files.has(r.id)); files.set(r.id,r);
	}
	const root=roots[0];
	if(!root) {valid(!incoming || !files.size); return;}
	valid(roots.length===1 && root.id==='');
	const s=await json<State>(root);
	fields(s,'version revision settings decks propositions reviews batches fileSources pendingSourceRemovals creationReceipts deletionReceipts');
	valid(s.version===1 && count(s.revision) && Array.isArray(s.decks) && object(s.propositions) && Array.isArray(s.reviews) && Array.isArray(s.batches));
	valid((s.fileSources===undefined || object(s.fileSources)) && (s.creationReceipts===undefined || Array.isArray(s.creationReceipts)) && (s.deletionReceipts===undefined || Array.isArray(s.deletionReceipts)));
	if(s.pendingSourceRemovals!==undefined) {
		valid(Array.isArray(s.pendingSourceRemovals));
		if(incoming || s.pendingSourceRemovals.length) busy(incoming);
		delete s.pendingSourceRemovals;
	}
	settings(s.settings); library(s);
	const decks=new Map(s.decks.map(d=>[d.id,d])), owners=new Set<string>(), fingerprints=new Set<string>(), lengths=new Map<string,number>();
	for(const [id,f] of Object.entries(s.fileSources??{})) {
		fields(f,'id name fingerprint deckId deckName newLimit');
		valid(uid(id) && id===f.id && nonblank(f.name) && !/\p{Cc}/u.test(f.name));
		unique(owners,f.deckId); unique(fingerprints,f.fingerprint,hash);
		const d=decks.get(f.deckId), file=files.get(id);
		valid(d && !d.sourceId && f.deckName===d.name && f.newLimit===d.newLimit && file,'Missing or inconsistent Flashcards source.');
		bound(file.bytes,2*MiB);
		const markdown=await text(file);
		valid(markdown.trim() && digest(JSON.stringify([f.name,markdown]))===f.fingerprint,'Invalid Flashcards source fingerprint.');
		lengths.set(id,markdown.length);
	}
	valid(!incoming || lengths.size===files.size,'Unowned Flashcards source.');
	batches(s,lengths,incoming);
	return s;
}
