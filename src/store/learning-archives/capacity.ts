import {workspaceOwner} from '../../core/workspace-use.ts';
import {statfs} from 'node:fs/promises';
import {archiveDir} from './paths.ts';
import {ArchiveError,MiB,stagingBudget} from './records.ts';

export interface Space {run<T>(fn:()=>Promise<T>):Promise<T>;release():boolean}
export function reserveSpace() {
	const budget={owner:workspaceOwner(),bytes:0};stagingBudget.budgets.add(budget);
	return {
		run:<T>(fn:()=>Promise<T>)=>stagingBudget.active.run(budget,fn),
		release:()=>stagingBudget.budgets.delete(budget),
	};
}
export async function heavy<T>(work:()=>Promise<T>) {
	if(stagingBudget.heavy)throw new ArchiveError(429,'archive_capacity','Another archive is being processed. Retry shortly.');
	stagingBudget.heavy=true;
	try {
		const disk=await statfs(archiveDir());
		if(disk.bavail*disk.bsize<4*MiB)throw new ArchiveError(507,'storage_full','Insufficient space for archive staging.');
		return await work();
	} finally {stagingBudget.heavy=false;}
}
