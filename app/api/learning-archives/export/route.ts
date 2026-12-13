import {exportDownload,withUser} from '@/src/server';

export const runtime='nodejs';
export const POST=withUser(exportDownload,{archive:true});
