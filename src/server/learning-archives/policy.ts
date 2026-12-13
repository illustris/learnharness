import {digest} from '../../store/learning-archives/records.ts';
import {admitPin,admitSlots,modelPolicyHash,type ArchivePolicy} from './models.ts';
export function policyUnchanged(policy:ArchivePolicy) {
	if(policy.hash!==modelPolicyHash()) return false;
	for(const d of policy.decisions) {
		const value=d.kind==='chat'?admitPin(d.input,[],d.previous):admitSlots(d.input,[],d.previous);
		if(digest(JSON.stringify([value]))!==d.hash) return false;
	}
	return true;
}
