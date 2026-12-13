import type {ImportOptions} from '../../core/learning-archives.ts';
import {object} from '../../store/learning-archives/json.ts';
import {fileId} from '../../store/learning-archives/records.ts';
import {choice} from './selection.ts';

export function importOptions(value:unknown):ImportOptions {
	choice(object(value) && Object.keys(value).every(k=>['mode','graph','links','sessionActions','enablePrompts'].includes(k)));
	choice(value.mode===undefined||value.mode==='restore'||value.mode==='merge');
	choice(value.graph===undefined||value.graph==='omit'||value.graph==='preserve');
	choice(value.enablePrompts===undefined||typeof value.enablePrompts==='boolean');
	if(value.links!==undefined) {
		choice(Array.isArray(value.links));
		const ids=new Set<string>();
		for(const link of value.links) {
			choice(object(link) && Object.keys(link).length===2 && typeof link.id==='string' && typeof link.linkTo==='string' && !ids.has(link.id));
			ids.add(link.id);
		}
	}
	if(value.sessionActions!==undefined) {
		choice(object(value.sessionActions));
		for(const [id,s] of Object.entries(value.sessionActions)) {
			choice(fileId.test(id)&&object(s)&&Object.keys(s).every(k=>k==='action'||k==='targetId'));
			choice(typeof s.action==='string' && ['skip','create','advance','fork'].includes(s.action));
			choice(s.targetId===undefined || (typeof s.targetId==='string' && fileId.test(s.targetId)));
		}
	}
	if(value.graph==='omit') choice(!value.enablePrompts && !(Array.isArray(value.links)&&value.links.length) && value.mode!=='restore');
	return value as ImportOptions;
}
