"use client";

import { useEffect, useRef, useState } from "react";
import type { ArchiveReport, ChatListItem, ExportReview, ImportOptions, ImportResult, ImportReview } from "@/src/core";
import { SettingsGroup, SettingsRow } from "./controls.tsx";
import { ArchiveReview } from "./archive-review.tsx";

const api = "/api/learning-archives";
const button = "rounded-sm border border-border px-3 py-1.5 text-xs font-ui hover:bg-muted disabled:opacity-50 disabled:cursor-not-allowed";
const primary = `${button} bg-foreground text-background hover:opacity-85 hover:bg-foreground`;

async function response(url: string, init?: RequestInit) {
	const result = await fetch(url, init);
	if (result.ok) return result;
	const detail = await result.json().catch(() => null);
	throw Object.assign(new Error(detail?.error ?? `Transfer failed (${result.status})`), { detail });
}
function post(url: string, data: unknown, signal?: AbortSignal) {
	return response(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data), signal });
}
function Report({ report }: { report: Pick<ArchiveReport, "counts" | "warnings"> & Partial<ArchiveReport> }) {
	return <div className="space-y-2 break-words text-xs">
		<dl className="grid grid-cols-2 gap-x-4 gap-y-1 rounded-md border border-border p-3">
			{Object.entries(report.counts).map(([key, count]) => <div key={key} className="flex flex-wrap justify-between gap-1">
				<dt className="text-muted-foreground">{key.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("-", " ")}</dt><dd className="tabular-nums">{count}</dd>
			</div>)}
		</dl>
		{!!report.dependencies?.length && <details><summary>Graph dependencies ({report.dependencies.length})</summary>
			<ul>{report.dependencies.map(node => <li key={node.id}>{node.name} ({node.id})</li>)}</ul></details>}
		{report.omissions && <p className="text-muted-foreground">Not included: {report.omissions.map(item => item.replaceAll("-", " ")).join(", ")}.</p>}
		{report.warnings.map((warning, index) => <p key={index}>{warning}</p>)}
	</div>;
}

export function LearningDataSection() {
	const [scope, setScope] = useState<"workspace" | "sessions">("workspace");
	const [chats, setChats] = useState<ChatListItem[]>([]);
	const [query, setQuery] = useState("");
	const [selected, setSelected] = useState(new Set<string>());
	const [download, setDownload] = useState<ExportReview>();
	const [upload, setUpload] = useState<string>();
	const [complete, setComplete] = useState(false);
	const [options, setOptions] = useState<ImportOptions>({});
	const [review, setReview] = useState<ImportReview>();
	const [stale, setStale] = useState(false);
	const [result, setResult] = useState<ImportResult>();
	const [error, setError] = useState("");
	const [status, setStatus] = useState("");
	const [busy, setBusy] = useState("");
	const [extracted, setExtracted] = useState(false);
	const controller = useRef<AbortController | null>(null);
	const current = useRef<string | undefined>(undefined);
	const applying = useRef(false);
	const picker = useRef<HTMLInputElement>(null);
	useEffect(() => () => {
		if (applying.current) return;
		controller.current?.abort();
		if (current.current) void fetch(`${api}/uploads/${current.current}`, {method:"DELETE", keepalive:true}).catch(() => {});
	}, []);

	async function run(name: string, job: (signal: AbortSignal) => Promise<void>) {
		const task = new AbortController(); controller.current = task;
		setBusy(name); setError(""); setStatus(name);
		try { await job(task.signal); }
		catch (e) {
			if (task.signal.aborted) return;
			const failure = e as Error & {detail?: {code?:string; uploadId?:string}};
			if (failure.detail?.code === "upload_active") {
				current.current = failure.detail.uploadId; setUpload(current.current);
			}
			if (failure.detail?.code === "preview_stale") setStale(true);
			setError(failure.message); setStatus("");
		} finally {
			if (controller.current === task) { controller.current = null; setBusy(""); }
		}
	}
	function selectScope(value: typeof scope) {
		setScope(value); setDownload(undefined);
		if (value === "sessions") void run("Loading sessions", async signal => {
			const data = await (await response("/api/chats", {signal})).json();
			setChats(data.chats); setStatus("");
		});
	}
	function choose(ids: Set<string>) { setSelected(ids); setDownload(undefined); }
	function reviewExport() {
		void run("Preparing export", async signal => {
			const data = scope === "sessions" ? {scope, chatIds:[...selected]} : {scope};
			setDownload(await (await post(`${api}/export/preview`, data, signal)).json());
			setStatus("Export ready for review");
		});
	}
	function saveArchive() {
		void run("Preparing download", async signal => {
			const blob = await (await post(`${api}/export`, {exportId:download?.exportId}, signal)).blob();
			const url = URL.createObjectURL(blob);
			const link = document.createElement("a"); link.href = url; link.download = "learnharness.lharchive"; link.click();
			setTimeout(() => URL.revokeObjectURL(url), 1000);
			setDownload(undefined); setStatus("Download started");
		});
	}
	async function preview(id:string, choices:ImportOptions, signal:AbortSignal) {
		setStale(true); setStatus("Checking archive and destination");
		const url = `${api}/uploads/${id}/preview`;
		const data:ImportReview = await (await post(url,choices,signal)).json();
		for (const section of ["sessions","nodes"] as const) {
			const total = data.counts[`${section}Total`] ?? 0;
			for (let page=1; page*100<total; page++) {
				const more = await (await response(`${url}?previewId=${data.previewId}&section=${section}&page=${page}`,{signal})).json();
				data[section].push(...more.rows);
			}
		}
		signal.throwIfAborted(); setReview(data); setStale(false); setStatus("Review the changes before applying");
	}
	function send(file:File) {
		setResult(undefined); setExtracted(false); setOptions({}); setReview(undefined); setComplete(false);
		void run("Uploading archive", async signal => {
			const {uploadId:id,chunkSize} = await (await post(`${api}/uploads`,{size:file.size},signal)).json();
			current.current=id; setUpload(id);
			let offset=0;
			while(offset<file.size) {
				const part=file.slice(offset,offset+chunkSize,"application/octet-stream");
				const result=await response(`${api}/uploads/${id}?offset=${offset}`,{method:"PUT",body:part,signal});
				offset=(await result.json()).nextOffset;
				setStatus(`Uploaded ${Math.floor(offset/file.size*100)}%`);
			}
			setComplete(true); await preview(id,{},signal);
		});
	}
	function cancel() {
		controller.current?.abort();
		void run("Cancelling",async () => {
			if (upload) await response(`${api}/uploads/${upload}`,{method:"DELETE"});
			current.current=undefined;setUpload(undefined);setReview(undefined);setComplete(false);setStatus("Upload cancelled");
		});
	}
	function apply() {
		void run("Applying changes",async () => {
			applying.current=true;
			try {
				const saved=await (await post(`${api}/uploads/${upload}/apply`,{previewId:review?.previewId})).json();
				setResult(saved);current.current=undefined;setUpload(undefined);setReview(undefined);setStatus("Import complete");
			} finally { applying.current=false; }
		});
	}
	function extract(ids:string[]) {
		setExtracted(true);
		void run("Requesting extraction",async signal => {
			const failed:string[]=[];
			for (const chatId of ids) {
				try {await post("/api/graph/coverage/extract",{chatId},signal);}
				catch {failed.push(chatId);}
			}
			setStatus(`${ids.length-failed.length} extraction requests accepted.`);
			if (failed.length) setError(`Extraction not admitted for ${failed.join(", ")}. Your import is complete.`);
		});
	}
	const locked=!!busy;
	return <SettingsGroup label="Learning data" testid="learning-data">
		<p className="text-xs text-muted-foreground">Archives are unencrypted. Messages and saved files can contain secrets and local paths. Original referenced files and unsent drafts are not included.</p>
		<SettingsRow label="Export" hint="Save a portable .lharchive file.">
			<div className="flex flex-wrap gap-3 text-xs">{(["workspace","sessions"] as const).map(value => <label key={value} className="flex items-center gap-1.5">
				<input type="radio" name="archive-scope" checked={scope===value} disabled={locked} onChange={()=>selectScope(value)}/>{value==="workspace"?"Whole workspace":"Sessions"}
			</label>)}</div>
		</SettingsRow>
		{scope==="sessions" && <fieldset disabled={locked} className="space-y-2">
			<input type="search" placeholder="Search sessions" aria-label="Search sessions" value={query} onChange={e=>setQuery(e.target.value)} className="w-full rounded-sm border border-border bg-background p-2 text-xs"/>
			<div className="flex flex-wrap items-center gap-2 text-xs"><button className={button} onClick={()=>choose(new Set(chats.map(c=>c.id)))}>Select all</button><button className={button} onClick={()=>choose(new Set())}>Clear selection</button>{selected.size} selected</div>
			<div className="max-h-52 overflow-y-auto">{chats.filter(c=>c.title.toLowerCase().includes(query.toLowerCase())).map(chat=><label key={chat.id} className="flex items-center gap-2 py-1 text-xs">
				<input type="checkbox" checked={selected.has(chat.id)} onChange={e=>{const next=new Set(selected);if(e.target.checked)next.add(chat.id);else next.delete(chat.id);choose(next);}}/>
				<span className="min-w-0 flex-1 break-words">{chat.title}</span><span className="text-muted-foreground">{chat.kind??"teach"}</span>
			</label>)}</div>
		</fieldset>}
		<div><button className={button} onClick={reviewExport} disabled={locked||(scope==="sessions"&&!selected.size)}>Review export</button></div>
		{download && <><Report report={download}/><div><button className={primary} onClick={saveArchive} disabled={locked}>Download archive</button></div></>}
		<div className="mt-2 border-t border-border pt-3">
			<SettingsRow label="Import" hint="Review sessions and graph links before writing anything.">
				<input hidden ref={picker} data-testid="archive-file" type="file" accept=".lharchive" onChange={e=>{const file=e.target.files?.[0];e.target.value="";if(file)send(file);}}/>
				{upload?<button className={button} disabled={busy==="Applying changes"||busy==="Cancelling"||busy==="Suggesting"} onClick={cancel}>Cancel upload</button>:<button className={button} disabled={locked} onClick={()=>picker.current?.click()}>Import archive</button>}
			</SettingsRow>
		</div>
		{status && <p role="status" className="text-xs">{status}</p>}
		{error && <p role="alert" className="break-words text-xs text-error">{error}</p>}
		{upload && review && <><Report report={review}/><ArchiveReview review={review} options={options} change={next=>{setOptions(next);setStale(true);}} disabled={locked} uploadId={upload} onBusy={value=>setBusy(value?"Suggesting":"")}/></>}
		{upload && complete && <div className="flex flex-wrap items-center gap-2">
			<button className={button} onClick={()=>void run("Refreshing",signal=>preview(upload,options,signal))} disabled={locked}>Refresh preview</button>
			<button className={primary} onClick={apply} disabled={locked||stale||!review?.canApply}>Apply import</button>
			{stale && <p className="text-xs text-muted-foreground">Refresh to review the latest choices.</p>}
		</div>}
		{result && <div className="space-y-2 text-xs"><Report report={result}/>
			{!!result.counts.paused && <p>Imported work is paused. Open a session to resume it.</p>}
			{result.sessionIds.map(id=><a key={id} className="block break-all underline" href={`/chat/${id}`}>Open {id}</a>)}
			{!!result.uncovered.length && <><p>Extraction runs inference for {result.uncovered.length} teaching sessions and may incur charges.</p><button className={button} disabled={locked||extracted} onClick={()=>extract(result.uncovered)}>Extract uncovered teaching messages</button></>}
		</div>}
	</SettingsGroup>;
}
