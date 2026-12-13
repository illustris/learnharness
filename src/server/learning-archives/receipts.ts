import type {ChatRecord} from '../../core/contracts/chat.ts';
import type {SessionReceipt} from '../../core/learning-archives.ts';
import {exact,object,strictJson} from '../../store/learning-archives/json.ts';
import {digest,fileId,valid} from '../../store/learning-archives/records.ts';

export interface Branch {
	id:string;
	// Lookup is in original space. Comparisons are always in destination space.
	original:SessionReceipt;
	base:SessionReceipt;
	jobs:Record<string,string>;
}
export interface Mapping {id:string; definition?:string; linked?:boolean}
export interface OriginReceipt {
	branches:Record<string,Branch[]>;
	mappings:Record<string,Mapping>;
	flashcards:Record<string,unknown>;
}
export interface ReceiptBook {version:1; origins:Record<string,OriginReceipt>}
export function receiptBook(raw:string|undefined,originId:string) {
	const book:ReceiptBook=raw?strictJson(raw):{version:1,origins:{}};
	exact(book,['version','origins']);valid(book.version===1 && object(book.origins));
	const origin=book.origins[originId]??={branches:{},mappings:{},flashcards:{}};
	valid(object(origin.branches)&&object(origin.mappings)&&object(origin.flashcards));
	for(const list of Object.values(origin.branches)) {
		valid(Array.isArray(list));
		for(const branch of list) valid(fileId.test(branch.id)&&object(branch.base)&&object(branch.original)&&object(branch.jobs));
	}
	for(const entry of Object.values(origin.mappings)) valid(object(entry)&&typeof entry.id==='string'&&fileId.test(entry.id));
	return {book,origin};
}
export function branchKey(chat:ChatRecord) {
	return digest(JSON.stringify(['chat',chat.id,chat.createdAt,chat.kind??'teach']));
}
export function mappingKey(kind:string,id:string,identity='') {
	return digest(JSON.stringify([kind,id,identity]));
}
