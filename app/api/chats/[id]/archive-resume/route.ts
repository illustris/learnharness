import {resumeRequest,withUser} from '@/src/server';

export const runtime='nodejs';
export const POST=withUser(async(request,{params}:{params:Promise<{id:string}>})=>{
	const {id}=await params;
	return resumeRequest(request,id);
});
