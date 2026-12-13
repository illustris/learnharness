import type {ChatRecord} from '../../core/contracts/chat.ts';
import type {ArchivePresentation} from '../../core/learning-archives.ts';
import {needsContinuation,probeHandoffOwed} from '../../core/native-messages.ts';
import {emit} from '../../core/event-bus.ts';
import {chatStore,clearArchiveHold} from '../../store/chats.ts';
import {jobStore} from '../../store/jobs.ts';
import {fileId} from '../../store/learning-archives/records.ts';
import {resumeImportedDeliveries} from '../jobs.ts';

export function archivePresentation(chat:ChatRecord):ArchivePresentation {
	const archive=chat.archive;
	if(!archive)return {};
	const imported=new Set(archive.importedMessageIds);
	const importedJobs=new Set(archive.importedJobIds);
	for(const m of chat.messages)if(m.id.startsWith('steer_') && importedJobs.has(m.id.slice(6)))imported.add(m.id);
	const pendingJobs=jobStore.listJobs(chat.id).filter(j=>importedJobs.has(j.id)&&j.delivery?.status==='pending').length;
	const handoff=probeHandoffOwed(chat.messages),continuation=needsContinuation(chat.messages);
	return {importedMessageIds:[...imported],archiveDeliveryPending:pendingJobs>0||handoff,
		...(archive.holdId?{archiveHold:{id:archive.holdId,pendingJobs,handoff,continuation}}:{})};
}
export function archiveHeldResponse() {
	return Response.json({code:'archive_held',error:'Resume the imported session first.'},{status:412});
}
export function releaseArchiveHold(id:string,holdId:string):Response {
	const chat=fileId.test(id)?chatStore.getChat(id):null;
	if(!chat)return Response.json({code:'not_found',error:'Session not found.'},{status:404});
	if(!chat.archive?.holdId)return Response.json({released:false,...archivePresentation(chat)});
	if(chat.archive.holdId!==holdId)return archiveHeldResponse();
	const released=clearArchiveHold(chat,holdId);
	const presentation=archivePresentation(released);
	emit('record-changed',{chatId:id});
	if(presentation.archiveDeliveryPending)resumeImportedDeliveries(id);
	return Response.json({released:true,...presentation});
}
