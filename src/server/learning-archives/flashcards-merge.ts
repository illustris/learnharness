import {randomUUID} from 'node:crypto';
import {digest, valid, type StagedRecord} from '../../store/learning-archives/records.ts';
import {object} from '../../store/learning-archives/json.ts';
import type {FlashcardPlan} from './flashcards.ts';
import type {Review, State} from './flashcards-data.ts';

function hash(value:unknown) {
	return digest(JSON.stringify(value,(_,v)=>object(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v));
}
function history(state:State) {
	const groups=new Map<string,Review[]>();
	for(const review of state.reviews) {
		const list=groups.get(review.propositionId)??[];
		list.push(review); groups.set(review.propositionId,list);
	}
	return groups;
}
function memberships(state:State) {
	const groups=new Map<string,string[]>();
	for(const d of state.decks) for(const id of d.propositionIds) {
		const list=groups.get(id)??[];
		list.push(d.id); groups.set(id,list);
	}
	return groups;
}
interface Branch {
	id:string; source:string; destination:string; events:string[]; cues:Record<string,string>; copy:boolean;
}

export function mergeLibrary(args:FlashcardPlan,input:State,out:State) {
	const {receipt,warnings}=args, files:StagedRecord[]=[];
	const merge=args.mode==='merge';
	const mappings=new Map<string,string>();
	function assign(kind:string,id:string,preferred:string,collision:boolean) {
		const key=`fc:${kind}:${digest(id)}`;
		const previous=mappings.get(kind+':'+id)??(merge?receipt[key]:undefined);
		const mapped=typeof previous==='string'?previous:collision?randomUUID():preferred;
		if(mapped!==id || kind==='deck' || kind==='upload' || kind==='historical-cue') receipt[key]=mapped;
		mappings.set(kind+':'+id,mapped);
		return mapped;
	}
	function mapped(kind:string,id:string) {
		return mappings.get(kind+':'+id)??id;
	}
	const uploads=new Map(args.incoming.filter(r=>r.kind==='flashcard-source').map(r=>[r.id,r]));
	const reserved=new Set(args.local.filter(r=>r.kind==='flashcard-source').map(r=>r.id));
	const fingerprints=new Map(Object.values(out.fileSources??{}).map(f=>[f.fingerprint,f]));
	const decks=new Map(out.decks.map(d=>[d.id,d]));
	const usedDecks=new Set(decks.keys());
	const usedCues=new Map<string,string>();
	for(const p of Object.values(out.propositions)) {
		if(p.sourceId) reserved.add(p.sourceId);
		for(const c of p.cues) usedCues.set(c.id,p.id);
	}
	for(const r of out.reviews) {
		usedCues.set(r.cueId,r.propositionId);
		for(const id of r.deckIds) usedDecks.add(id);
	}
	for(const r of out.creationReceipts??[]) usedCues.set(r.cueId,r.propositionId);
	for(const b of out.batches) {
		if(b.sourceId) reserved.add(b.sourceId);
		if(b.deckId) usedDecks.add(b.deckId);
	}
	const owned=new Map<string,string>();
	for(const f of Object.values(input.fileSources??{})) {
		const same=fingerprints.get(f.fingerprint);
		const id=assign('upload',f.id,same?.id??f.id,!same && reserved.has(f.id));
		if(same) {
			valid(same.id===id); owned.set(f.deckId,same.deckId);
		} else {
			valid(!reserved.has(id)); reserved.add(id);
			const file=uploads.get(f.id); valid(file);
			files.push({...file,id});
			owned.set(f.deckId,assign('deck',f.deckId,f.deckId,usedDecks.has(f.deckId)));
		}
	}
	const deckSource=new Set(Object.values(out.fileSources??{}).map(f=>f.deckId));
	for(const d of input.decks) {
		const existing=decks.get(d.id);
		if(d.sourceId) d.sourceId=args.sources.get(d.sourceId)??d.sourceId;
		const match=existing && !deckSource.has(d.id) && existing.name===d.name && existing.newLimit===d.newLimit && existing.sourceId===d.sourceId;
		const id=assign('deck',d.id,owned.get(d.id)??d.id,!owned.has(d.id) && !match && usedDecks.has(d.id));
		if(!decks.has(id)) {
			const deck={...d,id,propositionIds:[]};
			out.decks.push(deck); decks.set(id,deck);
		}
	}
	for(const f of Object.values(input.fileSources??{})) {
		const id=mapped('upload',f.id), deckId=mapped('deck',f.deckId);
		if(!out.fileSources?.[id]) (out.fileSources??={})[id]={...f,id,deckId};
	}
	function upload(id:string) {
		if(!mappings.has('upload:'+id)) assign('upload',id,id,reserved.has(id));
		return mapped('upload',id);
	}
	function deck(id:string) {
		if(!mappings.has('deck:'+id)) assign('deck',id,id,usedDecks.has(id));
		return mapped('deck',id);
	}
	const localHistory=history(out), incomingHistory=history(input), localMembers=memberships(out), incomingMembers=memberships(input);
	const reviewIds=new Map(out.reviews.map(r=>[r.id,r])), requestIds=new Set(out.reviews.map(r=>r.requestId)), ticketIds=new Set(out.reviews.map(r=>r.ticketId));
	const skip=new Set<Review>(), routes=new Map<string,Branch>();
	const branches=new Map<string,Branch[]>();
	const changedTargets=new Set<string>(), unchanged=new Set<string>();
	let copies=0;
	for(const [original,p] of Object.entries(input.propositions)) {
		const target=args.nodes.get(original)??original;
		if(p.snapshot) {
			p.snapshot.id=target;
			for(const pt of p.snapshot.provenance) pt.chatId=args.sources.get(pt.chatId)??pt.chatId;
		}
		if(p.sourceId) p.sourceId=upload(p.sourceId);
		p.id=target;
		const reviews=incomingHistory.get(original)??[], events=reviews.map(hash);
		const members=incomingMembers.get(original)!.map(deck);
		const source=hash([p,members,events]);
		const key='fc:branches:'+original;
		const saved:Branch[]=merge && Array.isArray(receipt[key])?[...receipt[key] as Branch[]]:[];
		branches.set(original,saved);
		const exact=saved.find(b=>b.source===source);
		const candidates=saved.filter(b=>b.events.length<events.length && b.events.every((e,i)=>events[i]===e)).sort((a,b)=>b.events.length-a.events.length);
		const prefix=candidates[0];
		const ambiguous=prefix && candidates.some(b=>b.events.length===prefix.events.length && b.id!==prefix.id);
		const older=saved.find(b=>events.length>0 && events.length<b.events.length && events.every((e,i)=>b.events[i]===e));
		// Diverged siblings can share events that now live on a remapped copy.
		let sibling:Branch|undefined, sharedLength=0;
		if(!exact && !older && !prefix) for(const candidate of saved) {
			let n=0;
			while(n<events.length && events[n]===candidate.events[n]) n++;
			if(n>sharedLength) {sharedLength=n; sibling=candidate;}
		}
		const prior=exact??older??prefix??sibling;
		let id=prior?.id??target;
		const identityChanged=id!==target && !prior?.copy && !!p.snapshot;
		if(identityChanged) id=target;
		const existing=out.propositions[id], localEvents=localHistory.get(id)??[];
		if(existing && !identityChanged && (exact || older)) {
			unchanged.add(original); routes.set(original,prior!);
			for(const r of reviews) skip.add(r);
			continue;
		}
		const localHash=hash([existing,localMembers.get(id)??[],localEvents]);
		const advance=existing && !ambiguous && !identityChanged && prior===prefix && prefix && prefix.destination===localHash;
		let common=0;
		while(common<reviews.length && common<localEvents.length) {
			const r=reviews[common]!;
			if(hash({...r,propositionId:id,cueId:prior?.cues[r.cueId]??r.cueId,deckIds:r.deckIds.map(deck)})!==hash(localEvents[common])) break;
			common++;
		}
		if(prior) {
			let shared=0;
			while(shared<events.length && events[shared]===prior.events[shared]) shared++;
			common=Math.max(common,shared);
		}
		for(let i=0;i<common;i++) skip.add(reviews[i]!);
		const same=existing && hash(existing)===hash(p) && common===reviews.length && common===localEvents.length;
		if(existing && !prior && common===reviews.length && common<localEvents.length && reviews.length &&
			p.version<=existing.version && p.name===existing.name && p.statement===existing.statement &&
			p.sourceId===existing.sourceId && hash(p.schedule)===hash(localEvents[common]!.before)) {
			const current=new Map(existing.cues.map(c=>[c.id,c]));
			if(p.cues.every(c=>current.get(c.id)?.question===c.question && current.get(c.id)?.answer===c.answer)) {
				unchanged.add(original);
				routes.set(original,{id,source,events,cues:{},copy:false,destination:localHash});
				continue;
			}
		}
		let copy=prior?.copy??false;
		// A reused local UUID with no shared cues or events is independent,
		// not a divergent schedule for the same learning target.
		const independent=existing && !prior && !common && !p.snapshot && !p.cues.some(c=>usedCues.get(c.id)===id);
		if(independent) {
			id=`${p.origin}:${randomUUID()}`;
			warnings.push('A Flashcards identity collision was kept separate.');
		} else if(existing && !same && !advance) {
			copy=true; id='manual:'+randomUUID(); copies++;
		} else if(advance) changedTargets.add(id);
		if(copy) {
			p.origin='manual'; p.name+=' (imported copy)'; delete p.sourceId; delete p.snapshot;
		}
		p.id=id;
		const cues:Record<string,string>={};
		for(const c of p.cues) {
			const old=c.id, owner=usedCues.get(old);
			c.id=(advance?prior?.cues[old]:undefined)??(owner && owner!==id?randomUUID():old);
			cues[old]=c.id; usedCues.set(c.id,id);
		}
		if(p.learningCueId) p.learningCueId=cues[p.learningCueId]!;
		if(!same) out.propositions[id]=p;
		const branch={id,source,events,cues,copy,destination:''};
		saved.push(branch); routes.set(original,branch);
	}
	if(copies) warnings.push(`${copies} conflicting Flashcards targets kept as imported copies. Destination schedules were preserved.`);
	const wanted=new Map<string,Set<string>>();
	for(const d of input.decks) {
		const id=deck(d.id), list=wanted.get(id)??new Set<string>();
		for(const pid of d.propositionIds) if(!unchanged.has(pid)) list.add(routes.get(pid)!.id);
		wanted.set(id,list);
	}
	for(const d of out.decks) {
		const additions=wanted.get(d.id);
		d.propositionIds=d.propositionIds.filter(id=>!changedTargets.has(id) || additions?.has(id));
		if(additions) {
			for(const id of d.propositionIds) additions.delete(id);
			for(const id of additions) d.propositionIds.push(id);
		}
	}
	function reference(r:{propositionId:string;cueId:string}) {
		const branch=routes.get(r.propositionId), old=r.cueId;
		r.propositionId=branch?.id??args.nodes.get(r.propositionId)??r.propositionId;
		const owner=usedCues.get(old);
		r.cueId=branch?.cues[old]??assign('historical-cue',old,old,!!owner && owner!==r.propositionId);
		usedCues.set(r.cueId,r.propositionId);
	}
	for(const r of input.reviews) {
		if(skip.has(r)) continue;
		reference(r); r.deckIds=r.deckIds.map(deck);
		const existing=reviewIds.get(r.id);
		if(existing && hash(existing)===hash(r)) continue;
		r.id=assign('review',r.id,r.id,!!existing);
		r.requestId=assign('review-request',r.requestId,r.requestId,requestIds.has(r.requestId));
		r.ticketId=assign('ticket',r.ticketId,r.ticketId,ticketIds.has(r.ticketId));
		if(!reviewIds.has(r.id)) {
			out.reviews.push(r); reviewIds.set(r.id,r); requestIds.add(r.requestId); ticketIds.add(r.ticketId);
		}
	}
	const finalHistory=history(out), finalMembers=memberships(out);
	for(const [original,route] of routes) if(!route.destination) {
		route.destination=hash([out.propositions[route.id],finalMembers.get(route.id)??[],finalHistory.get(route.id)??[]]);
		receipt['fc:branches:'+original]=branches.get(original);
	}
	const batches=new Map(out.batches.map(b=>[b.id,b]));
	const requests=new Set<string>(), chunks=new Set<string>();
	for(const b of out.batches) {
		requests.add(b.requestId);
		for(const c of b.chunks) {chunks.add(c.id); requests.add(c.requestId);}
	}
	for(const b of input.batches) {
		if(b.sourceId) b.sourceId=upload(b.sourceId);
		if(b.deckId) b.deckId=deck(b.deckId);
		for(const c of b.chunks) if(c.targetIds) c.targetIds=[...new Set(c.targetIds.map(id=>args.nodes.get(id)??id))];
		const original=batches.get(b.id);
		if(original && hash({...original,chunks:original.chunks.map(c=>({...c,taskId:null}))})===hash(b)) continue;
		b.id=assign('batch',b.id,b.id,!!original || chunks.has(b.id));
		if(batches.has(b.id)) continue;
		b.requestId=assign('batch-request',b.requestId,b.requestId,requests.has(b.requestId));
		for(const c of b.chunks) {
			c.id=assign('chunk',c.id,c.id,chunks.has(c.id) || batches.has(c.id));
			c.requestId=assign('chunk-request',c.requestId,c.requestId,requests.has(c.requestId));
		}
		out.batches.push(b);
	}
	// Retry hashes cover opaque original inputs. They cannot authorize a retry
	// under remapped identities, nor can a deletion ever be replayed here.
	const creations=new Map(out.creationReceipts?.map(r=>[r.requestId,r]));
	const deletions=new Map(out.deletionReceipts?.map(r=>[r.requestId,r]));
	const remapped=[...mappings].some(([key,id])=>key.slice(key.indexOf(':')+1)!==id) || [...routes].some(([id,b])=>b.id!==id || Object.entries(b.cues).some(([old,next])=>old!==next));
	for(const r of input.creationReceipts??[]) {
		const original=hash(r), previous=creations.get(r.requestId);
		reference(r);
		if(remapped || hash(r)!==original || previous) receipt['fc:creation:'+original]=r.hash;
		else (out.creationReceipts??=[]).push(r);
	}
	for(const r of input.deletionReceipts??[]) {
		if(remapped || deletions.has(r.requestId)) receipt['fc:deletion:'+hash(r)]=r.hash;
		else (out.deletionReceipts??=[]).push(r);
	}
	return files;
}
