import {readdir,rm} from 'node:fs/promises';
import {usersDir} from '../../../config.ts';
import {LOCAL_USER,runAs} from '../../core/user-context.ts';
import {blockWorkspace,workspaceBlocked,workspaceOwner,WorkspaceError,withArchiveCut} from '../../core/workspace-use.ts';
import {archiveDir,inspect} from '../../store/learning-archives/paths.ts';
import {fileId,privatePath} from '../../store/learning-archives/records.ts';
import {recoverTransactions} from '../../store/learning-archives/journal.ts';

const shared=globalThis as typeof globalThis & {__lhRecovery?:Map<string,Promise<void>>};
const recovering=shared.__lhRecovery??=new Map<string,Promise<void>>();
export async function ensureRecovered() {
	const owner=workspaceOwner();
	let pending=recovering.get(owner);
	if(!pending) {
		pending=withArchiveCut(async()=>{
			try {
				if(!await inspect(archiveDir(),true))return;
				await recoverTransactions();
				const staging=privatePath(archiveDir(),'staging');
				if(await inspect(staging,true))await rm(staging,{recursive:true,force:true});
			} catch {blockWorkspace();}
		});
		recovering.set(owner,pending);
	}
	await pending;
	if(workspaceBlocked())throw new WorkspaceError(503,'archive_recovery_required','This workspace needs archive recovery.');
}
export async function forEachWorkspace(visit:()=>Promise<void>):Promise<void> {
	if(process.env.LH_OIDC_ISSUER===undefined)return runAs(LOCAL_USER,visit);
	const root=usersDir();
	if(!await inspect(root,true))return;
	for(const entry of await readdir(root,{withFileTypes:true})) {
		if(!entry.isDirectory()||!fileId.test(entry.name))continue;
		await runAs({sub:entry.name},visit);
	}
}
export async function recoverArchiveOwners() {
	await forEachWorkspace(()=>ensureRecovered().catch(()=>{}));
	return process.env.LH_OIDC_ISSUER!==undefined||!workspaceBlocked();
}
