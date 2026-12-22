import {randomUUID} from 'node:crypto';
import {withArchiveCut} from '../../core/workspace-use.ts';
import {writeFileAtomicSync} from '../../store/atomic-write.ts';
import {readLive} from '../../store/learning-archives/inventory.ts';
import {object,strictJson} from '../../store/learning-archives/json.ts';
import {archiveDir,ensureDirectory,resolveTarget} from '../../store/learning-archives/paths.ts';
import {utf8,uuid,valid} from '../../store/learning-archives/records.ts';
import {readPeers} from '../../store/session-sync.ts';

export async function readOrigin() {
	const bytes=await readLive({kind:'origin',id:''});
	if(!bytes)return;
	const record=strictJson(utf8(bytes));
	valid(object(record)&&typeof record.originId==='string'&&uuid.test(record.originId));
	return record.originId;
}

// A download has already frozen this ID into its ZIP. It cannot adopt a
// different winner, whereas two concurrent pairings can share one origin.
export async function installOrigin(frozen?:string) {
	return withArchiveCut(async()=>{
		const existing=await readOrigin();
		if(existing) {valid(!frozen);return existing;}
		valid(!(await readPeers()).length);
		await ensureDirectory(archiveDir());
		const originId=frozen??randomUUID();
		writeFileAtomicSync(await resolveTarget({kind:'origin',id:''}),JSON.stringify({originId}),{mode:0o600});
		return originId;
	});
}
export async function ensureSyncOrigin():Promise<string> {
	return await readOrigin()??installOrigin();
}
