import {ArchiveError, bound, limits, text, valid, type StagedRecord} from "./records.ts";

const validUnicode = (s:string) => !/[\ud800-\udfff]/u.test(s);
// Inspect keys before JSON.parse can replace a duplicate (including escaped aliases).
export function strictJson<T = unknown>(source:string):T {
	const stack:(Set<string>|null)[]=[];
	try {
		for(let i=0;i<source.length;i++) {
			const c=source[i]!;
			if(c==='{' || c==='[') bound(stack.push(c==='{' ? new Set() : null),limits.depth,"JSON levels");
			else if(c==='}' || c===']') stack.pop();
			else if(c==='"') {
				const start=i;
				while(++i<source.length && source[i]!=='"') if(source[i]==='\\') i++;
				let j=i+1;
				while(j<source.length && /\s/.test(source[j]!)) j++;
				if(source[j]!==':') continue;
				const key:string=JSON.parse(source.slice(start,i+1)), keys=stack.at(-1);
				valid(keys && !keys.has(key) && !["__proto__","prototype","constructor"].includes(key));
				keys.add(key);
			}
		}
		return JSON.parse(source,(key,value)=>{
			if(typeof value === "string") valid(validUnicode(value));
			valid(validUnicode(key));
			if(typeof value === "number") valid(Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)));
			return value;
		});
	} catch(error) {
		if(error instanceof ArchiveError) throw error;
		throw new ArchiveError(422,"invalid_archive","Malformed archive JSON.");
	}
}
export async function json<T=unknown>(record:StagedRecord) {return strictJson<T>(await text(record));}
export function object(value:unknown): value is Record<string,unknown> {return !!value && typeof value === "object" && !Array.isArray(value);}
export function exact(value:unknown,fields:string[]): asserts value is Record<string,unknown> {
	valid(object(value) && Object.keys(value).every(k=>fields.includes(k)));
}
