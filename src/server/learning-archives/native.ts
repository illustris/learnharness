import type {SessionBundle} from '../../core/learning-archives.ts';
import type {JobRecord} from '../../core/contracts/jobs.ts';
import type {ArchiveReport} from '../../core/learning-archives.ts';
import {bundleIndex} from '../../store/learning-archives/bundles.ts';
import {pathReferenceCount} from '../../store/learning-archives/chat.ts';
import {stage,type StagedRecord} from '../../store/learning-archives/records.ts';

export interface NativeExport {
	dir:string;
	source:StagedRecord[];
	report:ArchiveReport;
	project:(bundle:SessionBundle)=>SessionBundle;
}
export async function stageNative({dir,source,report,project}:NativeExport) {
	const index=await bundleIndex(source,true,report.warnings);
	const records:StagedRecord[]=[];
	const counts=report.counts;
	let files=0;
	async function appendJobs(jobs:JobRecord[]) {
		for(const job of jobs) {
			records.push(await stage(dir,'job',job.id,JSON.stringify(job)));
			if(job.kind==='pdf') files++;
			if(job.delivery?.status==='pending') counts.pendingDeliveries=(counts.pendingDeliveries??0)+1;
		}
	}
	for(const id of index.chats.keys()) {
		const bundle=project(await index.load(id)),chat=bundle.chat;
		files+=pathReferenceCount(chat);
		counts.images=(counts.images??0)+Object.keys(chat.imageSnapshots??{}).length;
		counts.messages=(counts.messages??0)+chat.messages.length;
		records.push(await stage(dir,'chat',chat.id,JSON.stringify(chat)));
		await appendJobs(bundle.jobs);
	}
	for(const id of index.orphans) {
		report.warnings.push(`Historical jobs for missing session ${id} have no active owner.`);
		await appendJobs(await index.orphanJobs(id));
	}
	counts.referencedFiles=files;
	return records;
}
