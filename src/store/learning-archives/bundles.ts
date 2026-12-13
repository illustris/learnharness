import type {ChatRecord} from '../../core/contracts/chat.ts';
import type {JobRecord} from '../../core/contracts/jobs.ts';
import {validateChat} from './chat.ts';
import {portableJobs,validateJob,markerJobIds} from './jobs.ts';
import {json,object} from './json.ts';
import {valid,type StagedRecord} from './records.ts';

export interface BundleIndex {
	chats: Map<string,StagedRecord>;
	byOwner: Map<string,StagedRecord[]>;
	owners: Map<string,string>;
	orphans: string[];
	load(id:string):Promise<{chat:ChatRecord;jobs:JobRecord[]}>;
	orphanJobs(id:string):Promise<JobRecord[]>;
}
export async function bundleIndex(records:StagedRecord[],local:boolean,warnings:string[]):Promise<BundleIndex> {
	const chats=new Map<string,StagedRecord>(), byOwner=new Map<string,StagedRecord[]>(), owners=new Map<string,string>();
	for(const r of records) {
		if(r.kind==='chat') chats.set(r.id,r);
		if(r.kind!=='job') continue;
		const job=await json(r);
		validateJob(job,r.id,local);
		owners.set(job.id,job.chatId);
		let group=byOwner.get(job.chatId);
		if(!group) byOwner.set(job.chatId,group=[]);
		group.push(r);
	}
	async function jobsFor(id:string) {
		const jobs:JobRecord[]=[];
		for(const r of byOwner.get(id)??[]) jobs.push(await json<JobRecord>(r));
		return jobs;
	}
	const orphans=[...byOwner.keys()].filter(id=>!chats.has(id));
	async function load(id:string) {
		const r=chats.get(id); valid(r);
		const chat=await json(r);
		// Native resume references authorize a machine-local CLI session, never an import.
		if (local && object(chat)) {
			delete chat.antigravityResume;
			if (Array.isArray(chat.sideChats)) for (const thread of chat.sideChats) {
				if (object(thread)) delete thread.antigravityResume;
			}
		}
		validateChat(chat,id,warnings,local);
		for(const jobId of markerJobIds(chat)) {
			valid(!owners.has(jobId)||owners.get(jobId)===id,'A historical job belongs to another session.');
			owners.set(jobId,id);
		}
		return {chat,jobs:portableJobs(chat,await jobsFor(id),warnings)};
	}
	async function orphanJobs(id:string) {valid(!chats.has(id));return portableJobs(undefined,await jobsFor(id),warnings);}
	return {chats,byOwner,owners,orphans,load,orphanJobs};
}
