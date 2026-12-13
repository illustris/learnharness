import {coverageSlots,messageViewLines} from '../../core/coverage.ts';
import {failedOutputCallIds} from '../../core/native-messages.ts';
import type {CoverageEntry} from '../../core/contracts/graph.ts';
import type {ChatRecord} from '../../core/contracts/chat.ts';

export function coverageIndex(rows:CoverageEntry[]) {
	const byChat=new Map<string,CoverageEntry[]>();
	for(const row of rows) {
		let group=byChat.get(row.chatId);
		if(!group) byChat.set(row.chatId,group=[]);
		group.push(row);
	}
	return byChat;
}
export function mapCoverage(rows:CoverageEntry[],source:ChatRecord,target:ChatRecord) {
	const before=coverageSlots(source.messages),after=coverageSlots(target.messages);
	const oldFailures=failedOutputCallIds(source.messages),newFailures=failedOutputCallIds(target.messages);
	const valid=new Map<string,{fp:string;tokens:number}>();
	for(const [i,slot] of before.entries()) {
		const next=after[i];
		if(!next || !slot.tokens)continue;
		if(JSON.stringify(messageViewLines(slot.message,'',oldFailures))!==JSON.stringify(messageViewLines(next.message,'',newFailures)))continue;
		valid.set(slot.fp,{fp:next.fp,tokens:next.tokens});
	}
	return rows.flatMap(row=>valid.has(row.fp)?[{...row,chatId:target.id,...valid.get(row.fp)!}]:[]);
}
