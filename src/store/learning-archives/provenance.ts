import type {ArchivedHistory,ChatRecord} from '../../core/contracts/chat.ts';
import {object} from './json.ts';
import {fileId,uuid} from './records.ts';

type Field=NonNullable<ArchivedHistory['savedSchemas']>[number]['field'];
export function historicalSchemas(chat:ChatRecord,ids:Set<string>,visit:(messageId:string,index:number,field:Field,holder:Record<string,unknown>)=>void) {
	for(const msg of chat.messages) {
		if(!ids.has(msg.id))continue;
		for(const [index,pose] of Object.entries(msg.lhQuestions??{})) {
			if(!object(pose))continue;
			for(const field of ['questionSchema','answerSchema'] as const) if(Object.hasOwn(pose,field))visit(msg.id,Number(index),field,pose);
		}
		if(msg.role==='toolResult' && object(msg.details) && object(msg.details.pluginProblem)) {
			for(const field of ['problemSchema','submissionSchema'] as const)visit(msg.id,0,field,msg.details.pluginProblem);
		}
	}
}
export function validProvenance(chat:ChatRecord) {
	const a=chat.archive;
	if(!a || !Array.isArray(chat.messages) || !Array.isArray(a.importedMessageIds) || !Array.isArray(a.importedJobIds))return false;
	if(a.holdId!==undefined && (typeof a.holdId!=='string'||!uuid.test(a.holdId)))return false;
	if(a.savedSchemas!==undefined && !Array.isArray(a.savedSchemas))return false;
	if(a.importedJobIds.some(id=>typeof id!=='string'||!fileId.test(id))||a.importedMessageIds.some(id=>typeof id!=='string'||!id)) return false;
	const ids=new Set(a.importedMessageIds);
	if(ids.size!==a.importedMessageIds.length||new Set(a.importedJobIds).size!==a.importedJobIds.length)return false;
	let ok=true;
	const saved=new Set<string>();
	for(const item of a.savedSchemas??[]) {
		if(!item||!ids.has(item.messageId)||!Number.isSafeInteger(item.contentIndex)||!object(item.value))return false;
		const key=JSON.stringify([item.messageId,item.contentIndex,item.field]);
		if(saved.has(key))return false;
		saved.add(key);
	}
	try {
		historicalSchemas(chat,ids,(id,index,field,holder)=>{
			if(!object(holder[field]) || Object.keys(holder[field]).length || !saved.has(JSON.stringify([id,index,field])))ok=false;
		});
	} catch {return false;}
	return ok;
}
