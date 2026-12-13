import {startUpload,withUser} from '@/src/server';

export const runtime='nodejs';
export const POST=withUser(startUpload,{archive:true});
