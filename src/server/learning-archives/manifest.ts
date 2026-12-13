import pkg from "../../../package.json" with { type: "json" };
import {archiveKinds, type ArchiveManifest} from "../../core/learning-archives.ts";
import {isValidSegmentPath} from "../../core/prompt-segments.ts";
import {isThemeId} from "../../core/themes.ts";
import {exact, strictJson} from "../../store/learning-archives/json.ts";
import {bound, entries, fileId, limits, MiB, text, uuid, valid, type PortableSnapshot, type StagedRecord} from "../../store/learning-archives/records.ts";

export const exclusions = ["credentials","operator-policy","connections","file-access","attachments","original-notes","drafts","browser-state","temporary","plugin-code","plugin-tasks","other-plugin-data"];
export function checkManifest(m:ArchiveManifest) {
	exact(m,["format","version","appVersion","originId","scope","entries","omissions"]);
	valid(m.format==="learnharness-archive" && m.version===1 && typeof m.appVersion==='string' && /^\d+\.\d+\.\d+$/.test(m.appVersion));
	valid(typeof m.originId==='string' && uuid.test(m.originId) && ["workspace","sessions"].includes(m.scope));
	valid(Array.isArray(m.omissions) && m.omissions.every(o=>exclusions.includes(o)) && new Set(m.omissions).size===m.omissions.length);
	valid(Array.isArray(m.entries));
	bound(m.entries.length,limits.count,"records");
	const keys=new Set<string>();
	let total=Buffer.byteLength(JSON.stringify(m));
	bound(total,limits.manifest);
	for(const e of m.entries) {
		exact(e,["kind","id","bytes","sha256"]);
		const {kind,id,bytes,sha256}=e;
		valid(archiveKinds.includes(kind) && typeof id==='string' && Number.isSafeInteger(bytes) && bytes>=0 && typeof sha256==='string' && /^[0-9a-f]{64}$/.test(sha256));
		valid(kind==='prompt'?isValidSegmentPath(id):kind==='theme'?isThemeId(id):kind==='flashcard-source'?uuid.test(id):kind==='chat'||kind==='job'?fileId.test(id):id==='');
		valid(m.scope==='workspace' || archiveKinds.indexOf(kind)<=archiveKinds.indexOf('graph-format'));
		const key=`${kind}:${id.toLowerCase()}`;
		valid(!keys.has(key)); keys.add(key);
		bound(bytes,kind==='prompt'?MiB:kind==='flashcard-source'?2*MiB:limits.record);
		bound(total+=bytes,limits.expanded);
	}
	valid(m.scope==='workspace' || m.entries.some(e=>e.kind==='chat'));
}
export function snapshot(scope:ArchiveManifest['scope'],originId:string,records:StagedRecord[]):PortableSnapshot {
	const sorted=records.slice().sort((a,b)=>a.kind===b.kind?(a.id<b.id?-1:a.id===b.id?0:1):a.kind<b.kind?-1:1);
	const manifest:ArchiveManifest={format:'learnharness-archive',version:1,appVersion:pkg.version,scope,originId,entries:entries(sorted),omissions:exclusions};
	checkManifest(manifest);
	return {manifest,records:sorted};
}
export async function checkEncoding(record:StagedRecord) {
	const data=await text(record);
	if(record.kind==='prompt'||record.kind==='flashcard-source') return;
	if(['nodes','chains','coverage','sessions'].includes(record.kind)) {
		for(const row of data.split('\n')) if(row.trim()) strictJson(row);
	} else strictJson(data);
}
