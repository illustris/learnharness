import {ArchiveError} from '../../store/learning-archives/records.ts';
import {WorkspaceError} from '../../core/workspace-use.ts';

const errors={
	invalid_body:[400,'Invalid sync request.'], unauthorized:[401,'Invalid or revoked grant.'],
	forbidden:[403,'This action is not allowed.'],not_found:[404,'Link or session not found.'],
	selection_stale:[409,'Selection changed. Refresh and choose again.'],
	origin_mismatch:[409,'Workspace identity changed. Pair again.'],
	session_conflict:[409,'Sync stopped — resolve using Learning data export/import, then share again.'],
	sync_busy:[409,'A sync is already running.'],workspace_busy:[409,'Workspace busy. Try again later.'],
	preview_stale:[409,'Workspace changed. Try again.'],upload_offset:[409,'Unexpected upload offset.'],
	archive_limit:[413,'Archive or control message exceeds the limit.'],invalid_archive:[422,'Invalid archive or workspace record.'],
	archive_capacity:[429,'Archive capacity reached. Try again later.'],peer_unauthorized:[502,'Peer rejected the token. Reconnect.'],
	peer_unavailable:[502,'Peer unavailable or invalid response.'],archive_recovery_required:[503,'Workspace needs recovery.'],
	storage_full:[507,'Insufficient storage.'],
} as const;
export type SyncCode=keyof typeof errors;
export function needsPairing(error?:string) {
	return error==='origin_mismatch'||error==='peer_unauthorized'||error==='forbidden';
}
export function failure(code:SyncCode,nextOffset?:number) {
	const [status,message]=errors[code];
	return new ArchiveError(status,code,message,nextOffset===undefined?undefined:{nextOffset});
}
export function requireSync(condition:unknown,code:SyncCode='invalid_body'):asserts condition {
	if(!condition)throw failure(code);
}
export function safeFailure(e:unknown) {
	if(e instanceof ArchiveError||e instanceof WorkspaceError) {
		if(Object.hasOwn(errors,e.code))return failure(e.code as SyncCode,e.code==='upload_offset'&&e instanceof ArchiveError?e.detail?.nextOffset as number:undefined);
		if(e.code==='invalid_choices')return failure('invalid_body');
	}
	return failure((e as NodeJS.ErrnoException)?.code==='ENOSPC'?'storage_full':'invalid_archive');
}
