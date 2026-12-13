import {randomUUID} from 'node:crypto';
import {ARCHIVED_CHAT_VERSION,CURRENT_CHAT_VERSION,type ArchivedHistory} from '../../core/contracts/chat.ts';
import type {SessionBundle} from '../../core/learning-archives.ts';
import {activeProblemOf,danglingQuestionOf,needsContinuation,probeHandoffOwed,toLlmMessages} from '../../core/native-messages.ts';
import {phaseAt3Lh} from '../../core/phases.ts';
import {projectView} from '../../core/view.ts';
import {historicalSchemas,validProvenance} from '../../store/learning-archives/provenance.ts';
import {valid} from '../../store/learning-archives/records.ts';
import type {HistoryPolicy} from './planner.ts';

export function portableBundle(input:SessionBundle):SessionBundle {
	const {archive,...chat}=structuredClone(input.chat);
	if(archive) {
		valid(validProvenance(input.chat));
		const saved=new Map(archive.savedSchemas?.map(s=>[JSON.stringify([s.messageId,s.contentIndex,s.field]),s.value]));
		historicalSchemas(chat,new Set(archive.importedMessageIds),(id,index,field,holder)=>{
			holder[field]=saved.get(JSON.stringify([id,index,field]));
		});
	}
	return {chat:{...chat,version:CURRENT_CHAT_VERSION},jobs:input.jobs};
}
function isolate(result:SessionBundle,previous?:SessionBundle) {
	const chat=structuredClone(result.chat);
	const old=previous?.chat.archive;
	const prefix=new Set(previous?.chat.messages.map(m=>m.id));
	const sidePrefix=new Set(previous?.chat.sideChats?.flatMap(t=>t.messages.map(m=>m.id)));
	const owned=new Set(previous?.jobs.map(j=>j.id));
	const ids=new Set(old?.importedMessageIds),jobs=new Set(old?.importedJobIds);
	for(const thread of chat.sideChats??[]) for(const m of thread.messages) if(!sidePrefix.has(m.id))ids.add(m.id);
	for(const m of chat.messages)if(!prefix.has(m.id))ids.add(m.id);
	for(const job of result.jobs)if(!owned.has(job.id))jobs.add(job.id);
	const archive:ArchivedHistory={importedMessageIds:[...ids],importedJobIds:[...jobs]};
	historicalSchemas(chat,ids,(messageId,contentIndex,field,holder)=>{
		(archive.savedSchemas??=[]).push({messageId,contentIndex,field,value:holder[field]});
		holder[field]={};
	});
	chat.archive=archive;chat.version=ARCHIVED_CHAT_VERSION;
	valid(validProvenance(chat));
	return {chat,jobs:result.jobs};
}
function folds({chat}:SessionBundle) {
	const {messages}=chat;
	phaseAt3Lh(messages); danglingQuestionOf(messages); activeProblemOf(messages);
	projectView(messages);toLlmMessages(messages);
}
export const historyPolicy:HistoryPolicy={
	portable:portableBundle,
	validate(bundle){folds(isolate(bundle));},
	install(result,previous) {
		const bundle=isolate(result,previous);
		folds(bundle);
		const {chat,jobs}=bundle,metadata=chat.archive!;
		const pending=jobs.filter(j=>j.delivery?.status==='pending');
		const owed=probeHandoffOwed(chat.messages)||needsContinuation(chat.messages);
		const newWork=pending.some(j=>!previous?.jobs.some(p=>p.id===j.id)) || (owed && chat.messages.length!==(previous?.chat.messages.length??0));
		const hold=previous?.chat.archive?.holdId;
		if((pending.length||owed)&&(hold||newWork)) metadata.holdId=hold??randomUUID();
		return {bundle,held:!!metadata.holdId};
	},
};
