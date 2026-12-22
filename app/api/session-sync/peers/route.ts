import {sessionSyncPeers,withUser} from '@/src/server';

export const runtime='nodejs';
export const GET=withUser(sessionSyncPeers,{archive:true});
export const POST=withUser(sessionSyncPeers,{archive:true});
