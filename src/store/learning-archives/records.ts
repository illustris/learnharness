import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash, randomUUID} from "node:crypto";
import path from "node:path";
import {readFile, writeFile} from "node:fs/promises";
import type {ArchiveEntry, ArchiveKind, ArchiveManifest} from "../../core/learning-archives.ts";

export const MiB = 1024 * 1024;
export const limits = {zip:128 * MiB, expanded:256 * MiB, record:32 * MiB, manifest:4 * MiB, count:10000, depth:64};
export const fileId = /^[A-Za-z0-9_-]{1,128}$/;
export const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
export class ArchiveError extends Error {
	constructor(readonly status:number, readonly code:string, message:string, readonly detail?:Record<string, unknown>) {super(message);}
}
export function valid(condition:unknown, message = "Unsupported or corrupt learning archive."): asserts condition {
	if (!condition) throw new ArchiveError(422, "invalid_archive", message);
}
export function bound(size:number, max:number, label = "bytes") {
	if (size > max) throw new ArchiveError(413,"archive_limit",`${size} ${label} exceeds the limit of ${max}. Select fewer sessions.`);
}
export const digest = (data:Buffer|string) => createHash("sha256").update(data).digest("hex");
export const privatePath = (dir:string,...parts:string[]) => path.join(/* turbopackIgnore: true */ dir,...parts);
export interface StagedRecord extends ArchiveEntry { file:string }
export interface PortableSnapshot {manifest:ArchiveManifest; records:StagedRecord[]}
export async function stage(dir:string, kind:ArchiveKind, id:string, data:string|Buffer):Promise<StagedRecord> {
	const bytes = Buffer.byteLength(data);
	charge(bytes);
	bound(bytes,limits.record);
	const file = privatePath(dir, randomUUID());
	await writeFile(file,data,{mode:0o600,flag:"wx"});
	return {kind,id,file,bytes,sha256:digest(data)};
}
export function utf8(bytes:Buffer) {
	try {return new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes);}
	catch {throw new ArchiveError(422,"invalid_archive","Invalid UTF-8 in archive.");}
}
export async function text(record:StagedRecord) {return utf8(await readFile(record.file));}
export function entries(records:StagedRecord[]) {return records.map(({kind,id,bytes,sha256}) => ({kind,id,bytes,sha256}));}

interface Budget {owner:string;bytes:number}
interface Quotas {budgets:Set<Budget>;active:AsyncLocalStorage<Budget>;heavy:boolean}
const state=globalThis as typeof globalThis & {__lhArchiveQuotas?:Quotas};
export const stagingBudget:Quotas=state.__lhArchiveQuotas??={budgets:new Set<Budget>(),active:new AsyncLocalStorage<Budget>(),heavy:false};
export function charge(bytes:number) {
	const budget=stagingBudget.active.getStore();if(!budget)return;
	let mine=bytes,total=bytes;
	for(const other of stagingBudget.budgets) {
		if(other.owner===budget.owner)mine+=other.bytes;
		total+=other.bytes;
	}
	if(mine>1024*MiB||total>2048*MiB)throw new ArchiveError(429,'archive_capacity','Staging capacity reached. Cancel unused transfers or retry later.');
	budget.bytes+=bytes;
}
