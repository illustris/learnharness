import {lstat,mkdir} from 'node:fs/promises';
import path from 'node:path';
import coreIds from '../../../core-plugins.json' with {type:'json'};
import {dataRoot,graphFormatFile,ledgerFiles,PATHS,positionsFile,promptsOverrideDir,renderSettingsFile,settingsFile,sourceOrganizationFile,sourcesFile,themesDir,userPaths} from '../../../config.ts';
import {archiveKinds,type ArchiveKey} from '../../core/learning-archives.ts';
import {isValidSegmentPath} from '../../core/prompt-segments.ts';
import {isThemeId} from '../../core/themes.ts';
import {requireCurrentUser,scopedUserTag} from '../../core/user-context.ts';
import {safePluginDataDirectory} from '../plugin-data-paths.ts';
import {fileId,privatePath,uuid,valid} from './records.ts';

export type LocalKey = ArchiveKey | {kind:'receipts'|'success'|'origin';id:string};
export function owner():string {
	if(process.env.LH_OIDC_ISSUER===undefined) return 'local';
	requireCurrentUser();
	const tag=scopedUserTag(); valid(tag);
	return `user:${tag}`;
}
export function root() {owner();return dataRoot();}
export function archiveDir() {return privatePath(root(),'.learning-archives');}
export async function inspect(file:string,directory=false) {
	const relative=path.relative(PATHS.data,file);
	valid(!relative.startsWith('..') && !path.isAbsolute(relative));
	const parts=relative.split(path.sep);
	let current=PATHS.data;
	for(const [i,part] of parts.entries()) {
		current=privatePath(current,part);
		const stat=await lstat(current).catch(e=>{if(e.code==='ENOENT')return undefined; throw e;});
		if(!stat) return;
		valid(!stat.isSymbolicLink() && (directory || i<parts.length-1 ? stat.isDirectory() : stat.isFile() && stat.nlink===1),'Unsafe workspace record or directory.');
		if(i===parts.length-1) return stat;
	}
}
export async function ensureDirectory(dir:string) {
	owner();
	if(!await inspect(dir,true)) {
		userPaths();
		await mkdir(dir,{recursive:true,mode:0o700});
		valid(await inspect(dir,true));
	}
	return dir;
}
/** Only this mapping can designate a live publication or recovery target. */
export async function resolveTarget({kind,id}:LocalKey):Promise<string> {
	const base=root();
	valid(typeof id==='string');
	if(kind==='success') {valid(uuid.test(id));return privatePath(archiveDir(),'success',id+'.json');}
	if(kind==='receipts'||kind==='origin') {valid(!id);return privatePath(archiveDir(),kind+'.json');}
	valid(archiveKinds.includes(kind));
	if(kind==='chat'||kind==='job') {valid(fileId.test(id));return privatePath(base,kind+'s',id+'.json');}
	if(kind==='theme') {valid(isThemeId(id));return privatePath(themesDir(),id+'.json');}
	if(kind==='prompt') {valid(isValidSegmentPath(id));return privatePath(promptsOverrideDir(),id);}
	if(kind==='flashcard-source') valid(uuid.test(id)); else valid(!id);
	switch(kind) {
		case 'nodes':case 'chains':case 'coverage':case 'sessions':return ledgerFiles()[kind];
		case 'positions':return positionsFile();
		case 'organization':return sourceOrganizationFile();
		case 'sources':return sourcesFile();
		case 'render':return renderSettingsFile();
		case 'graph-format':return graphFormatFile();
		case 'settings':return settingsFile();
	}
	const plugin=kind==='flashcard-source'?'flashcards':kind;
	valid(coreIds.includes(plugin));
	const directory=privatePath(base,'core-plugin-data');
	await inspect(privatePath(directory,plugin),true);
	const data=safePluginDataDirectory(privatePath(base,'plugins'),plugin,{directory,ids:coreIds},false)??privatePath(directory,plugin);
	return kind==='flashcard-source'?privatePath(data,'sources',id+'.md'):privatePath(data,kind==='flashcards'?'flashcards.json':'settings.json');
}
