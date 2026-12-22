import type {ArchiveLink} from '../../core/learning-archives.ts';
import type {ArchiveGraph} from '../../store/learning-archives/graph.ts';
import type {OriginReceipt} from './receipts.ts';

export interface GraphContext {
	syncChatId?:string;
	incoming:ArchiveGraph;
	local:ArchiveGraph;
	originId:string;
	receipt:OriginReceipt;
	warnings:string[];
	nodes:Map<string,string>;
	sources:Map<string,string>;
	notePaths?:Map<string,string>;
	deletedSources?:Set<string>;
	messages:Map<string,Map<string,string>>;
	reservedNodes:Set<string>;
	reservedSources:Set<string>;
	links:ArchiveLink[];
	mode:'restore'|'merge';
}
