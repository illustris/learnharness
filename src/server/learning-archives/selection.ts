import type {ArchiveSelection} from '../../core/learning-archives.ts';
import {captureInventory} from '../../store/learning-archives/inventory.ts';
import {object} from '../../store/learning-archives/json.ts';
import {ArchiveError,fileId} from '../../store/learning-archives/records.ts';

export function choice(ok:unknown):asserts ok {
	if(!ok) throw new ArchiveError(400,'invalid_choices','Invalid archive selection. Refresh and review your choices.');
}
export function selection(value:unknown):ArchiveSelection {
	choice(object(value));
	if(value.scope==='workspace') {
		choice(Object.keys(value).length===1);
		return {scope:'workspace'};
	}
	const ids=value.chatIds;
	choice(value.scope==='sessions' && Object.keys(value).length===2 && Array.isArray(ids) && ids.length>0);
	choice(ids.every(id=>typeof id==='string' && fileId.test(id)) && new Set(ids).size===ids.length);
	return {scope:'sessions',chatIds:ids};
}
export async function captureSelection(dir:string,input:ArchiveSelection) {
	const ids=input.scope==='sessions'?new Set(input.chatIds):undefined;
	const inventory=await captureInventory(dir,!ids,ids);
	if(ids) choice(inventory.records.filter(r=>r.kind==='chat').length===ids.size);
	return inventory;
}
