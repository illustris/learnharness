import {AsyncLocalStorage} from 'node:async_hooks';
import {providerKeyPresent} from '../keys.ts';
import type {ChatRecord,ChatSettings} from '../../core/contracts/chat.ts';
import {CUSTOM_PROVIDER} from '../../core/auth-keys.ts';
import {CLAUDE_CODE_PROVIDER} from '../../core/contracts/claude-code.ts';
import {ANTIGRAVITY_PROVIDER} from '../../core/contracts/antigravity.ts';
import {MODEL_SLOTS,type ModelsSettings} from '../../core/settings.ts';
import {clampChatLevel,clampModelsLevels,sharedModelRefusal,validateChatSettings,validateModelsSettings} from '../model-catalog.ts';
import {loadOperatorModels,modelSelectionRefusal} from '../operator-models.ts';
import {effectiveSettings} from '../stores.ts';
import {digest} from '../../store/learning-archives/records.ts';

const fallback='An unavailable or managed model preference was omitted. The destination selection or inherited model will be used.';
function excluded(pin:ChatSettings) {
	return pin.model?.provider===CUSTOM_PROVIDER.id || pin.model?.provider===CLAUDE_CODE_PROVIDER || pin.model?.provider===ANTIGRAVITY_PROVIDER;
}
export function portableChatSettings(chat:ChatRecord,warnings:string[]) {
	if(!chat.settings || !excluded(chat.settings)) return chat;
	warnings.push('A local-only session model binding was excluded.');
	const {settings:_,...record}=chat;
	return record;
}
// Neither catalog discovery nor any provider call belongs on a preview path.
export function admitPin(pin:ChatSettings|undefined,warnings:string[],previous?:ChatSettings):ChatSettings|undefined {
	if(!pin || (!pin.model && !pin.thinkingLevel)) return pin;
	let result:ChatSettings|undefined;
	if(excluded(pin) || modelSelectionRefusal() || sharedModelRefusal([pin]) || !validateChatSettings(pin).ok || (pin.model && !providerKeyPresent(pin.model.provider))) {
		warnings.push(fallback);
		result=previous;
	} else result=clampChatLevel(pin,pin.thinkingLevel && !pin.model?effectiveSettings().models.strong:null);
	policyTrace.getStore()?.decisions.push({kind:'chat',input:pin,previous,hash:digest(JSON.stringify([result]))});
	return result;
}
export function admitSlots(slots:ModelsSettings,warnings:string[],previous?:ModelsSettings):ModelsSettings {
	const admitted:ModelsSettings={};
	for(const name of MODEL_SLOTS) {
		const pin=slots[name];
		if(!pin) continue;
		const section={[name]:pin};
		if(excluded(pin) || modelSelectionRefusal() || sharedModelRefusal([pin]) || !validateModelsSettings(section).ok || (pin.model && !providerKeyPresent(pin.model.provider))) {
			warnings.push(fallback);
			if(previous?.[name]) admitted[name]=previous[name];
		} else Object.assign(admitted,clampModelsLevels(section));
	}
	policyTrace.getStore()?.decisions.push({kind:'slots',input:slots,previous,hash:digest(JSON.stringify([admitted]))});
	return admitted;
}
export function modelPolicyHash() {
	return digest(JSON.stringify([loadOperatorModels(),process.env.LH_DEFAULT_QUIZZING]));
}

// Cache-only admission decisions are checked again at commit.
type Decision = {kind:'chat';input:ChatSettings;previous?:ChatSettings;hash:string}
	| {kind:'slots';input:ModelsSettings;previous?:ModelsSettings;hash:string};
export interface ArchivePolicy {hash:string;decisions:Decision[]}
export const policyTrace=new AsyncLocalStorage<ArchivePolicy>();
