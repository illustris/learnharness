import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {after,test} from 'node:test';
import {runAs} from '../src/core/user-context.ts';
import {stage} from '../src/store/learning-archives/records.ts';

const data=fs.mkdtempSync(path.join(os.tmpdir(),'lh-transactions-'));
process.env.LH_DATA_DIR=data;
process.env.LH_AUTH_FILE=path.join(data,'auth.json');
fs.writeFileSync(process.env.LH_AUTH_FILE,'{}');
process.env.LH_OIDC_ISSUER='https://idp.example';
after(()=>fs.rmSync(data,{recursive:true,force:true}));

// Config captures the data root on first import; load its dependents only after isolation.
const {archiveDir,ensureDirectory,root,resolveTarget}=await import('../src/store/learning-archives/paths.ts');
const {publish,recoverTransactions,readSuccess}=await import('../src/store/learning-archives/journal.ts');
const operation=randomUUID(),upload=randomUUID();
const result={counts:{chat:1,job:1},sessionIds:['chat_a'],uncovered:['chat_a'],warnings:['example']};
const before=['{ "version": 1 }\n',undefined,'{"version":1,"origins":{}}'] as const;
const next=['{"version":2}','{"id":"job_b"}','{"version":1,"origins":{"new":{}}}'] as const;
const blocked={status:503,code:'archive_recovery_required'};

async function locations() {
	const files=await Promise.all([
		resolveTarget({kind:'chat',id:'chat_a'}),resolveTarget({kind:'job',id:'job_b'}),
		resolveTarget({kind:'receipts',id:''}),resolveTarget({kind:'success',id:operation})
	]);
	const tx=path.join(archiveDir(),'transactions',operation);
	return {files,tx,journal:path.join(tx,'journal.json'),other:path.join(root(),'chats','unrelated.json')};
}
async function seed() {
	const paths=await locations();
	for(const [i,bytes] of before.entries())if(bytes!==undefined) {
		await ensureDirectory(path.dirname(paths.files[i]!));
		await fsp.writeFile(paths.files[i]!,bytes);
	}
	await fsp.writeFile(paths.other,'unrelated');
	const staging=await ensureDirectory(path.join(archiveDir(),'staging'));
	const changes=[await stage(staging,'chat','chat_a',next[0]),await stage(staging,'job','job_b',next[1])];
	return {...paths,changes};
}
async function verify(committed:boolean) {
	const {files,tx,other}=await locations();
	for(const [i,bytes] of (committed?next:before).entries()) {
		if(bytes===undefined)assert.equal(fs.existsSync(files[i]!),false);
		else assert.equal(await fsp.readFile(files[i]!,'utf8'),bytes);
	}
	assert.deepEqual(await readSuccess(operation,upload),committed?result:undefined);
	assert.equal(fs.existsSync(files[3]!),committed);
	assert.equal(await fsp.readFile(other,'utf8'),'unrelated');
	assert.equal(fs.existsSync(tx),false);
	if(!committed)assert.equal(fs.existsSync(path.dirname(files[1]!)),false,'remove the newly created job directory');
	for(const file of files)if(fs.existsSync(path.dirname(file))) {
		assert.deepEqual((await fsp.readdir(path.dirname(file))).filter(n=>n.endsWith('.tmp')),[]);
	}
}

test('success survives a lost acknowledgment but cannot be replayed by a different upload or owner',async t=>{
	await runAs({sub:'ack'},async()=>{
		const {changes,files}=await seed();
		await publish(operation,changes,next[2],result,upload);
		await fsp.rm(path.dirname(changes[0]!.file),{recursive:true});
		await publish(operation,changes,next[2],result,upload);
		await verify(true);
		assert.equal(await readSuccess(operation,randomUUID()),undefined);
		assert.equal(await readSuccess(operation),undefined);
		await runAs({sub:'other'},async()=>assert.equal(await readSuccess(operation,upload),undefined));
		await assert.rejects(publish(operation,[],undefined,result,randomUUID()));
		await verify(true);
		const later=Date.now()+31*60000;
		t.mock.method(Date,'now',()=>later);
		assert.equal(await readSuccess(operation,upload),undefined);
		await recoverTransactions();
		assert.equal(fs.existsSync(files[3]!),false);
		assert.equal(await fsp.readFile(files[2]!,'utf8'),next[2]);
	});
});

test('no-op writes only its retry receipt; even byte-identical targets keep their inode and timestamps',async()=>{
	await runAs({sub:'noop'},async()=>{
		const {files,changes}=await seed();
		const identical=await stage(path.dirname(changes[0]!.file),'chat','chat_a',before[0]);
		const noChanges={counts:{},sessionIds:[],uncovered:[],warnings:[]};
		const original=fs.statSync(files[0]!);
		await publish(operation,[identical],next[2],noChanges);
		const now=fs.statSync(files[0]!);
		assert.equal(now.ino,original.ino);
		assert.equal(now.mtimeMs,original.mtimeMs);
		assert.equal(await fsp.readFile(files[2]!,'utf8'),before[2]);
		assert.deepEqual(await readSuccess(operation),noChanges);
		const empty=randomUUID();
		await publish(empty,[],undefined,noChanges);
		assert.deepEqual(await readSuccess(empty),noChanges);
	});
});

test('space refusal, altered staging, duplicate destinations and unsafe targets leave all records alone',async t=>{
	await runAs({sub:'invalid'},async()=>{
		const {changes}=await seed();
		t.mock.method(fsp,'statfs',async()=>({bavail:0n,bsize:4096n}));
		await assert.rejects(publish(operation,changes,next[2],result,upload),{status:507});
		t.mock.restoreAll();
		await verify(false);
		const first=changes[0]!;
		for(const bad of [first,{...first,id:'CHAT_A'},{...first,id:'../elsewhere'},{...first,kind:'origin' as never,id:''}]) {
			await assert.rejects(publish(operation,[first,bad],next[2],result,upload));
			await verify(false);
		}
		const {files,other}=await locations();
		const link=path.join(root(),'alias');
		await fsp.link(files[0]!,link);
		await assert.rejects(publish(operation,changes,next[2],result,upload));
		await fsp.unlink(link);
		if(process.platform!=='win32') {
			await fsp.symlink(path.dirname(other),path.dirname(files[1]!));
			await assert.rejects(publish(operation,changes,next[2],result,upload));
			await fsp.unlink(path.dirname(files[1]!));
		}
		await verify(false);
		await fsp.writeFile(changes[1]!.file,'altered');
		await assert.rejects(publish(operation,changes,next[2],result,upload));
		await verify(false);
	});
});

for(const fault of ['prepare',0,1,2,3,'commit','after commit'] as const) {
	test(`I/O error at ${fault}: return only a durable result or the complete pre-import workspace`,async t=>{
		await runAs({sub:`io-${String(fault).replace(' ','-')}`},async()=>{
			const {files,journal,changes}=await seed();
			const renameSync=fs.renameSync,rename=fsp.rename;
			let writes=0,failed=false;
			function fail():never {failed=true;throw Object.assign(new Error('fault'),{code:'EIO'});}
			t.mock.method(fs,'renameSync',(...args:Parameters<typeof renameSync>)=>{
				if(args[1]===journal) {
					writes++;
					if((writes===1 && fault==='prepare') || (writes===2 && fault==='commit'))fail();
				}
				renameSync(...args);
				if(writes===2 && fault==='after commit')fail();
			});
			t.mock.method(fsp,'rename',async(...args:Parameters<typeof rename>)=>{
				await rename(...args);
				if(!failed && typeof fault==='number' && args[1]===files[fault])fail();
			});
			const applying=publish(operation,changes,next[2],result,upload);
			if(fault==='after commit')await applying;
			else await assert.rejects(applying,{code:'EIO'});
			assert.ok(failed);
			await verify(fault==='after commit');
			await recoverTransactions();
			await verify(fault==='after commit');
		});
	});
}

test('failed undo preserves evidence; invalid journals, missing images and third-party writes fail closed',async t=>{
	await runAs({sub:'blocked'},async()=>{
		const {changes,files,journal,tx}=await seed();
		const rename=fsp.rename;
		let undo=false;
		t.mock.method(fsp,'rename',async(...args:Parameters<typeof rename>)=>{
			if(args[1]===files[2])undo=true;
			if(undo)throw new Error('persistent I/O failure');
			await rename(...args);
		});
		await assert.rejects(publish(operation,changes,next[2],result,upload),blocked);
		t.mock.restoreAll();
		assert.equal(await fsp.readFile(files[0]!,'utf8'),next[0]);
		for(const file of [journal,path.join(tx,'old-0'),path.join(tx,'new-1'),files[0]!]) {
			const bytes=await fsp.readFile(file);
			await fsp.writeFile(file,'corrupt');
			await assert.rejects(recoverTransactions(),blocked);
			assert.equal(await fsp.readFile(file,'utf8'),'corrupt');
			assert.ok(fs.existsSync(journal));
			await fsp.writeFile(file,bytes);
		}
		const old=path.join(tx,'old-0');
		await fsp.unlink(old);
		await assert.rejects(recoverTransactions(),blocked);
		await fsp.writeFile(old,before[0]);
		await runAs({sub:'healthy'},async()=>{
			assert.equal(await readSuccess(operation,upload),undefined);
			const healthy=await seed();
			await publish(operation,healthy.changes,next[2],result,upload);
			await verify(true);
		});
		await recoverTransactions();
		await verify(false);
	});
});

// Kill the real writer inside the filesystem calls: no finally/catch or
// orderly return from publish/recovery. No production failpoints needed.
const child=`
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import {runAs} from './src/core/user-context.ts';
import {publish,recoverTransactions} from './src/store/learning-archives/journal.ts';
const {users,stop,files,journal,args}=JSON.parse(process.env.LH_TRANSACTION_CASE);
for(const sub of users)await runAs({sub},async()=>{
	if(!stop)return recoverTransactions();
	const crash=()=>process.exit(77);
	const renameSync=fs.renameSync,rename=fsp.rename;
	let journals=0;
	fs.renameSync=(from,to)=>{
		if(to===journal && stop==='scratch')crash();
		renameSync(from,to);
		if(to===journal && ++journals===(stop==='prepared'?1:stop==='committed'?2:0))crash();
	};
	fsp.rename=async(from,to)=>{
		if(stop==='temp' && to===files[1])crash();
		await rename(from,to);
		if(to===files[stop] || (stop==='rollback' && to===files[2]))crash();
	};
	if(stop==='rollback')await recoverTransactions();
	else await publish(...args);
});`;
function processCase(input:object,status:number) {
	const run=spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',child],{
		env:{...process.env,LH_TRANSACTION_CASE:JSON.stringify(input)},timeout:30000,encoding:'utf8'
	});
	assert.equal(run.status,status,`${run.error??''} ${run.stderr}`);
}

test('process stops at preparation, each publication, mid-rollback and commit; two fresh server restarts',async()=>{
	const users:string[]=[];
	for(const stop of ['scratch','prepared','0','temp','1','2','3','committed']) {
		const sub=`crash-${stop}`;users.push(sub);
		await runAs({sub},async()=>{
			const {files,changes,journal}=await seed();
			const input={users:[sub],stop,files,journal,args:[operation,changes,next[2],result,upload]};
			processCase(input,77);
			await fsp.rm(path.dirname(changes[0]!.file),{recursive:true});
			if(stop==='committed') {
				await fsp.writeFile(files[0]!,'external edit');
				await assert.rejects(recoverTransactions(),blocked);
				assert.equal(await fsp.readFile(files[0]!,'utf8'),'external edit');
				assert.ok(fs.existsSync(journal));
				await fsp.writeFile(files[0]!,next[0]);
			}
			if(stop==='3') {
				assert.ok(fs.existsSync(files[3]!));
				await assert.rejects(readSuccess(operation,upload),blocked);
				processCase({...input,stop:'rollback'},77);
				assert.equal(fs.existsSync(files[3]!),false);
				assert.equal(await fsp.readFile(files[2]!,'utf8'),before[2]);
				assert.equal(await fsp.readFile(files[0]!,'utf8'),next[0]);
			}
		});
	}
	for(let boot=0;boot<2;boot++) {
		processCase({users},0);
		for(const sub of users)await runAs({sub},()=>verify(sub==='crash-committed'));
	}
});
