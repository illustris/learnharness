/** Directions are always relative to the connector, even on the host. */
export type SyncDirection = 'push' | 'pull' | 'both';

export interface SyncRunResult {
	pushed: number;
	pulled: number;
	unchanged: number;
	conflicts: number;
	failed: number;
}

export interface SyncShareStatus {
	offerId: string;
	chatId: string;
	title: string;
	source: 'host' | 'connector';
	state: 'offered' | 'accepted' | 'stopped' | 'conflict';
	present: boolean;
	lastError?: string;
}

export interface SyncPeerStatus {
	id: string;
	name: string;
	role: 'host' | 'connector';
	origin?: string;
	allow: SyncDirection;
	automatic?: SyncDirection | 'off';
	autoOffer: boolean;
	/** Only 'all' consents to linking existing matching copies. */
	autoAccept: 'off' | 'new' | 'all';
	shares: SyncShareStatus[];
	lastRunAt?: string;
	lastResult?: SyncRunResult;
	lastError?: string;
	running: boolean;
}

export interface SyncStatus {
	canHost: boolean;
	peers: SyncPeerStatus[];
	/** Returned only in the response that creates a host grant. */
	token?: string;
	result?: SyncRunResult;
}
