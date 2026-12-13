import {reviewUpload,withUser} from '@/src/server';

export const runtime='nodejs';
const handler=withUser(async(request,{params}:{params:Promise<{id:string}>})=>{
	const {id}=await params;
	return reviewUpload(request,id);
},{archive:true});
export const GET=handler;
export const POST=handler;
