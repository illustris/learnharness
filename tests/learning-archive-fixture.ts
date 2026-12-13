import {randomUUID,createHash} from 'node:crypto';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {DEFAULT_THEME} from '../src/core/themes.ts';

export async function seedCustomizations(root:string) {
	const plugin=join(root,'core-plugin-data','flashcards');
	for(const dir of ['themes','prompts','core-plugin-data/flashcards/sources']) await mkdir(join(root,dir),{recursive:true});
	const settings={version:1,agent:{tools:{explain:false},prompts:{'system-prompt.md':false},workerRequestConcurrency:77,fileAccess:{restricted:true,folders:['~/SECRET_FOLDER']}},appearance:{theme:'archive-green'},customProvider:{baseUrl:'SECRET_ENDPOINT'},secret:'SECRET_SECTION'};
	await writeFile(join(root,'settings.json'),JSON.stringify(settings));
	await writeFile(join(root,'themes','archive-green.json'),JSON.stringify({name:'Archive Green',colors:DEFAULT_THEME.colors,mode:'dark'}));
	await writeFile(join(root,'prompts','system-prompt.md'),'');
	const source=randomUUID(),deck=randomUUID(),id=`file:${randomUUID()}`,name='Saved.md',markdown='# Exact\r\n\nStudy\n';
	const fingerprint=createHash('sha256').update(JSON.stringify([name,markdown])).digest('hex');
	const state={version:1,revision:3,settings:{retention:0.9,learningSteps:[1,10],relearningSteps:[10],dayStart:4,fuzz:false,chunkBudget:4000,modelOverride:null},
		fileSources:{[source]:{id:source,name,fingerprint,deckId:deck,deckName:name,newLimit:20}},
		decks:[{id:deck,name,newLimit:20,propositionIds:[id]}],batches:[],reviews:[],
		propositions:{[id]:{id,origin:'file',sourceId:source,name:'Study',statement:'Example',cues:[{id:randomUUID(),question:'When?',answer:'Now.',latestRating:null}],
			schedule:{due:1700000000000,stability:0,difficulty:0,elapsed_days:0,scheduled_days:0,reps:0,lapses:0,learning_steps:0,state:0,last_review:null},firstReviewedAt:null,learningCueId:null,version:1}}};
	await writeFile(join(plugin,'flashcards.json'),JSON.stringify(state));
	await writeFile(join(plugin,'sources',source+'.md'),markdown);
	return {state,source,markdown};
}
