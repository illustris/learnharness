import {exportPreview,withUser} from '@/src/server';

export const runtime='nodejs';
export const POST=withUser(exportPreview,{archive:true});
