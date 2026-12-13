import {charge} from '../../store/learning-archives/records.ts';
import {createHash,randomUUID} from "node:crypto";
import {createReadStream,createWriteStream} from "node:fs";
import {open,readFile,rm,type FileHandle} from "node:fs/promises";
import {Readable,Transform} from "node:stream";
import {pipeline} from "node:stream/promises";
import {crc32,createDeflateRaw,createInflateRaw} from "node:zlib";
import type {ArchiveManifest} from "../../core/learning-archives.ts";
import {strictJson} from "../../store/learning-archives/json.ts";
import {ArchiveError,bound,limits,privatePath,utf8,valid,type PortableSnapshot,type StagedRecord} from "../../store/learning-archives/records.ts";
import {checkEncoding,checkManifest,snapshot} from "./manifest.ts";

function meter(limit:number) {
	let size=0, crc=0;
	const sha=createHash('sha256');
	const stream=new Transform({transform(chunk:Buffer,_,done){
		try { bound(size+=chunk.length,limit); sha.update(chunk); crc=crc32(chunk,crc); done(null,chunk); }
		catch(e){done(e as Error);}
	}});
	return {stream,result:()=>({size,crc,sha256:sha.digest('hex')})};
}
async function put(fd:FileHandle,b:Buffer,offset:number) {
	charge(b.length);
	bound(offset+b.length, limits.zip);
	let n=0;
	while(n<b.length) {
		const {bytesWritten}=await fd.write(b,n,b.length-n,offset+n);
		valid(bytesWritten); n+=bytesWritten;
	}
	return offset+n;
}
export async function writeArchive(input:PortableSnapshot,file:string,signal:AbortSignal):Promise<void> {
	const {manifest,records}=snapshot(input.manifest.scope,input.manifest.originId,input.records);
	const fd=await open(file,'wx',0o600);
	let cursor=0;
	const table:Buffer[]=[];
	try {
		for(let i=-1;i<records.length;i++) {
			signal.throwIfAborted();
			const record=records[i];
			if(record) await checkEncoding(record);
			const name=Buffer.from(record?`records/${i}`:'manifest.json');
			const start=cursor, data=start+30+name.length;
			cursor=data;
			const input=record?createReadStream(record.file):Readable.from([Buffer.from(JSON.stringify(manifest))]);
			const count=meter(record?.bytes??limits.manifest);
			await pipeline(input,count.stream,createDeflateRaw(),async chunks=>{
				for await(const chunk of chunks) cursor=await put(fd,chunk,cursor);
			},{signal});
			const {size,crc,sha256}=count.result();
			valid(!record || (sha256===record.sha256 && size===record.bytes));
			const h=Buffer.alloc(30);
			h.writeUInt32LE(0x04034b50); h.writeUInt16LE(20,4); h.writeUInt16LE(0x800,6);
			h.writeUInt16LE(8,8); h.writeUInt16LE(33,12); h.writeUInt32LE(crc,14);
			h.writeUInt32LE(cursor-data,18); h.writeUInt32LE(size,22); h.writeUInt16LE(name.length,26);
			await put(fd,Buffer.concat([h,name]),start);
			const c=Buffer.alloc(46);
			c.writeUInt32LE(0x02014b50); c.writeUInt16LE(0x314,4); h.copy(c,6,4);
			c.writeUInt32LE(0o100600*65536,38); c.writeUInt32LE(start,42);
			table.push(c,name);
		}
		const directory=Buffer.concat(table),end=Buffer.alloc(22);
		end.writeUInt32LE(0x06054b50); end.writeUInt16LE(table.length/2,8); end.writeUInt16LE(table.length/2,10);
		end.writeUInt32LE(directory.length,12); end.writeUInt32LE(cursor,16);
		await put(fd,end,await put(fd,directory,cursor));
	} catch(e) {await rm(file,{force:true});throw e;}
	finally {await fd.close();}
}
async function get(fd:FileHandle,pos:number,n:number) {
	valid(pos>=0);
	const data=Buffer.alloc(n);
	let at=0;
	while(at<n) {
		const {bytesRead}=await fd.read(data,at,n-at,pos+at);
		valid(bytesRead); at+=bytesRead;
	}
	return data;
}
async function directory(fd:FileHandle,signal:AbortSignal) {
	const {size}=await fd.stat(); bound(size,limits.zip);
	const end=await get(fd,size-22,22);
	const total=end.readUInt16LE(10),start=end.readUInt32LE(16),length=end.readUInt32LE(12);
	bound(total-1,limits.count,'records');
	valid(total && end.readUInt32LE()===0x06054b50 && !end.readUInt32LE(4) && !end.readUInt16LE(20) && end.readUInt16LE(8)===total && start+length===size-22 && length<=total*60);
	const table=await get(fd,start,length);
	const members=new Map<string,{offset:number;from:number;compressed:number;bytes:number;method:number;crc:number}>();
	let cursor=0,expanded=0;
	for(let i=0;i<total;i++) {
		signal.throwIfAborted();
		const c=table.subarray(cursor,cursor+46);
		valid(c.length===46 && c.readUInt32LE()===0x02014b50);
		const flags=c.readUInt16LE(8),method=c.readUInt16LE(10),compressed=c.readUInt32LE(20),bytes=c.readUInt32LE(24),n=c.readUInt16LE(28);
		const attrs=c.readUInt32LE(38),mode=(attrs>>>16)&0xf000,offset=c.readUInt32LE(42);
		valid(c.readUInt16LE(6)<=20 && !c.readUInt32LE(30) && !c.readUInt16LE(34) && !(attrs&0x418) && (!mode||mode===0x8000));
		valid(!(flags&~0x800) && (method===8 || (method===0 && compressed===bytes)) && n<=14);
		const raw=table.subarray(cursor+46,cursor+46+n),name=utf8(raw);
		valid(raw.length===n && !members.has(name) && (name==='manifest.json'||/^records\/(0|[1-9]\d{0,3})$/.test(name)));
		bound(bytes,name==='manifest.json'?limits.manifest:limits.record);bound(expanded+=bytes,limits.expanded);
		const from=offset+30+n;
		valid(from+compressed<=start);
		const local=await get(fd,offset,n+30);
		valid(local.readUInt32LE()===0x04034b50 && local.subarray(4,30).equals(c.subarray(6,32)) && local.subarray(30).equals(raw));
		members.set(name,{offset,from,compressed,bytes,method,crc:c.readUInt32LE(16)});
		cursor+=46+n;
	}
	let next=0;
	for(const m of [...members.values()].sort((a,b)=>a.offset-b.offset)) {
		valid(m.offset===next); next=m.from+m.compressed;
	}
	valid(next===start && cursor===length);
	return members;
}
export async function readArchive(file:string,staging:string,signal:AbortSignal):Promise<PortableSnapshot> {
	const fd=await open(file,'r');
	try {
		const members=await directory(fd,signal);
		async function decode(name:string) {
			const m=members.get(name);valid(m);
			charge(m.bytes);
			const target=privatePath(staging,randomUUID());
			const source=m.compressed?createReadStream(file,{start:m.from,end:m.from+m.compressed-1}):Readable.from([]);
			const output=createWriteStream(target,{flags:'wx',mode:0o600});
			const count=meter(m.bytes);
			if(m.method===8) {
				const inflate=createInflateRaw();
				await pipeline(source,inflate,count.stream,output,{signal});
				valid(inflate.bytesWritten===m.compressed);
			} else await pipeline(source,count.stream,output,{signal});
			const {size,sha256,crc}=count.result();
			valid(size===m.bytes && crc===m.crc);
			return {file:target,bytes:size,sha256};
		}
		const header=await decode('manifest.json');
		const manifest=strictJson<ArchiveManifest>(utf8(await readFile(header.file)));
		checkManifest(manifest);
		valid(manifest.entries.length===members.size-1);
		const records:StagedRecord[]=[];
		for(const [i,entry] of manifest.entries.entries()) {
			const data=await decode(`records/${i}`);
			valid(data.bytes===entry.bytes && data.sha256===entry.sha256);
			const record={...entry,file:data.file};
			await checkEncoding(record); records.push(record);
		}
		return {manifest,records};
	} catch(e) {
		if((e as NodeJS.ErrnoException).code?.startsWith('Z_')) throw new ArchiveError(422,'invalid_archive','Invalid compressed data.');
		throw e;
	} finally {await fd.close();}
}
