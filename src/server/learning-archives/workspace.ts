import {randomUUID} from 'node:crypto';
import {readFile,rm} from 'node:fs/promises';
import {extractionStatuses,isChatExtractionRunning} from '../../agent/subagents/extraction.ts';
import {blockWorkspace,withArchiveCut} from '../../core/workspace-use.ts';
import type {ArchiveSelection} from '../../core/learning-archives.ts';
import {captureInventory} from '../../store/learning-archives/inventory.ts';
import {publish,readSuccess} from '../../store/learning-archives/journal.ts';
import {ArchiveError,digest,privatePath,valid} from '../../store/learning-archives/records.ts';
import {ensureDirectory,owner} from '../../store/learning-archives/paths.ts';
import {runningWorkBlocker} from '../chats.ts';
import {compactionInFlight} from '../compaction.ts';
import {archiveDeliveryBusy} from '../jobs.ts';
import {assertArchivePlugins} from '../plugins.ts';
import {sideChats} from '../side-chat.ts';
import {captureSelection} from './selection.ts';
import type {ImportPlan} from './planner.ts';
import {policyUnchanged} from './policy.ts';

export async function captureWorkspace(dir:string,selection?:ArchiveSelection) {
	return withArchiveCut(async()=>{
		assertArchivePlugins();
		if(extractionStatuses().length)throw new ArchiveError(409,'workspace_busy','Wait for extraction to finish.');
		const inventory=selection?await captureSelection(dir,selection):await captureInventory(dir);
		for(const r of inventory.records) if(r.kind==='chat') {
			if(runningWorkBlocker(r.id)||compactionInFlight(r.id)||isChatExtractionRunning(r.id)||Object.keys(sideChats.list(r.id)?.answering??{}).length)
				throw new ArchiveError(409,'workspace_busy','Wait for active sessions to settle.');
		}
		return inventory;
	});
}
export interface BoundPlan extends ImportPlan {
	owner:string;uploadId:string;archiveHash:string;optionsHash:string;
}
export async function commitPlan(plan:BoundPlan,dir:string,archiveHash:string,optionsHash:string) {
	return withArchiveCut(async()=>{
		valid(owner()===plan.owner);
		const id=plan.review.previewId;
		const complete=await readSuccess(id,plan.uploadId);
		if(complete)return complete;
		const affected=new Set<string>();
		for(const change of plan.changes) {
			if(change.kind==='chat' && archiveDeliveryBusy(change.id))throw new ArchiveError(409,'workspace_busy','Wait for pending local work or skip the affected session.');
			if(['flashcards','drawing-pad','rich-code-blocks'].includes(change.kind))affected.add(change.kind);
			valid(digest(await readFile(change.file))===change.sha256);
		}
		assertArchivePlugins(affected);
		const recheck=await ensureDirectory(privatePath(dir,randomUUID()));
		try {
			const inventory=await captureInventory(recheck);
			if(plan.destinationHash!==inventory.hash || !policyUnchanged(plan.policy)||archiveHash!==plan.archiveHash||optionsHash!==plan.optionsHash)
				throw new ArchiveError(409,'preview_stale','The workspace or choices changed. Refresh the preview.');
		} finally {await rm(recheck,{force:true,recursive:true});}
		try {await publish(id,plan.changes,plan.receipts,plan.result,plan.uploadId);}
		catch(e) {if((e as ArchiveError)?.status===503)blockWorkspace();throw e;}
		return plan.result;
	});
}
