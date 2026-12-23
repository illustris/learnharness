/// <reference lib="es2024.promise" />
import {AsyncLocalStorage} from 'node:async_hooks';
import {requireCurrentUser,scopedUserTag} from './user-context.ts';

interface Lease {owner:string;generation:number;exclusive:boolean}
interface Gate {uses:number;generation:number;cut?:Promise<void>;blocked:boolean}
interface Registry {gates:Map<string,Gate>;lease:AsyncLocalStorage<Lease>}
const shared=globalThis as typeof globalThis & {__lhWorkspaceUse?:Registry};
const registry=shared.__lhWorkspaceUse??={gates:new Map<string,Gate>(),lease:new AsyncLocalStorage<Lease>()};
export class WorkspaceError extends Error {
	constructor(readonly status:number,readonly code:string,message:string){super(message);}
}
export function workspaceOwner() {
	if(process.env.LH_OIDC_ISSUER===undefined)return 'local';
	requireCurrentUser();
	return `user:${scopedUserTag()!}`;
}
function gate() {
	const key=workspaceOwner();
	let state=registry.gates.get(key);
	if(!state)registry.gates.set(key,state={uses:0,generation:0,blocked:false});
	return state;
}
export function workspaceBusy() {return !!gate().cut;}
export function workspaceInUse() {
	const state=gate();return state.uses>0||!!state.cut;
}
export function workspaceBlocked() {return gate().blocked;}
export function blockWorkspace() {gate().blocked=true;}
export async function waitForArchiveCut() {
	const state=gate();
	while(state.cut)await state.cut;
}
function available(state:Gate) {
	if(state.blocked)throw new WorkspaceError(503,'archive_recovery_required','This workspace needs archive recovery.');
	if(state.cut)throw new WorkspaceError(423,'workspace_busy','Learning data transfer in progress. Try again shortly.');
}
export function claimWorkspaceUse() {
	const state=gate();available(state);
	state.uses++;
	let active=true;
	return ()=>{if(active){active=false;state.uses--;}};
}
export async function withWorkspaceUse<T>(fn:()=>T|Promise<T>):Promise<T> {
	const release=claimWorkspaceUse();
	try {return await registry.lease.run({owner:workspaceOwner(),generation:gate().generation,exclusive:false},fn);}
	finally {release();}
}
export async function withArchiveCut<T>(fn:()=>Promise<T>):Promise<T> {
	const state=gate();
	if(state.uses||state.cut)throw new WorkspaceError(409,'workspace_busy','Wait for ongoing workspace activity to finish.');
	available(state);
	const {promise,resolve}=Promise.withResolvers<void>();
	state.cut=promise;
	try {return await registry.lease.run({owner:workspaceOwner(),generation:++state.generation,exclusive:true},fn);}
	finally {state.generation++;delete state.cut;resolve();}
}
export function assertWorkspaceWrite() {
	const token=registry.lease.getStore();
	if(!token && process.env.LH_OIDC_ISSUER!==undefined && !scopedUserTag())return; // process-wide stores
	const state=gate();
	if(token && (token.owner!==workspaceOwner()||token.generation!==state.generation))throw new WorkspaceError(423,'workspace_busy','Expired workspace operation.');
	if(!token?.exclusive)available(state);
}
