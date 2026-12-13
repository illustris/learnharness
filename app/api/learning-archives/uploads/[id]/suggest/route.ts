import {suggestUpload,withUser} from '@/src/server';

export const runtime='nodejs';
const handler=withUser(async(request,{params}:{params:Promise<{id:string}>})=>{
	const {id}=await params;
	return suggestUpload(request,id);
},{archive:true});
export const POST=handler;
