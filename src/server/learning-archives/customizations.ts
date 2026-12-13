import type {ImportReview} from '../../core/learning-archives.ts';
import type {StagedRecord} from '../../store/learning-archives/records.ts';
import {portablePreferences,planPreferences} from './preferences.ts';
import {portableFlashcards,planFlashcards} from './flashcards.ts';

export async function exportCustomizations(records:StagedRecord[],dir:string,warnings:string[]) {
	const preferences=await portablePreferences(records,dir,warnings);
	const library=await portableFlashcards(records,dir,warnings);
	return [...preferences,...library];
}
export interface CustomizationInput {
	incoming:StagedRecord[];
	local:StagedRecord[];
	dir:string;
	mode:'restore'|'merge';
	enablePrompts:boolean;
	warnings:string[];
	nodes:Map<string,string>;
	sources:Map<string,string>;
	receipt:Record<string,unknown>;
}
export interface CustomizationPlan {
	changes:StagedRecord[];
	sections:string[];
	prompts:ImportReview['prompts'];
}
export async function planCustomizations(input:CustomizationInput):Promise<CustomizationPlan> {
	const preferences=await planPreferences(input);
	const library=await planFlashcards(input);
	const changes=[...preferences.changes,...library];
	for(const kind of ['flashcards','rich-code-blocks','drawing-pad']) {
		if(!input.incoming.some(record=>record.kind===kind)) continue;
		input.warnings.push(changes.some(record=>record.kind===kind)
			? `Turn off ${kind} before applying changes to its saved data.`
			: `Kept existing ${kind} data.`);
	}
	return {...preferences,changes};
}
