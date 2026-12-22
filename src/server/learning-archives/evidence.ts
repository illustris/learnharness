import { randomBytes } from "node:crypto";
import type { GraphChain, GraphNode, ProvenancePoint } from "../../core/contracts/graph.ts";
import { chainKey } from "../../core/graph.ts";
import type { NodeReview } from "../../core/learning-archives.ts";
import type { ArchiveGraph } from "../../store/learning-archives/graph.ts";
import { digest } from "../../store/learning-archives/records.ts";
import type { GraphContext } from "./graph-context.ts";
import { mappingKey, type Mapping } from "./receipts.ts";
import { choice } from "./selection.ts";
import { sliceGraph } from "./closure.ts";

// A selected-session projection can strip aliases and points even on the
// defining row. Neither is part of the proposition's incarnation.
function definition(node: GraphNode): string {
	return digest(JSON.stringify([node.name, node.statement, node.createdAt]));
}

function definitions(rows: GraphNode[]) {
	const first = new Map<string, GraphNode>();
	for (const row of rows) if (!first.has(row.id)) first.set(row.id, row);
	return first;
}

function fresh(prefix: "n_" | "arg_", reserved: Set<string>): string {
	let id: string;
	do id = prefix + randomBytes(6).toString("hex"); while (reserved.has(id));
	return id;
}

const normalized = (statement: string) => statement.trim().replace(/\s+/g, " ").toLowerCase();
const argument = (row: GraphChain) => chainKey(row.premises, row.conclusion);
// A deliberate endpoint relink makes a different argument, not a replay of
// the deleted one. Bind both the source and the mapped argument.
const chainReceipt = (row: GraphChain, key: string) => mappingKey("chain", row.id, JSON.stringify([argument(row), key]));

/** Resolve every reference before comparing any session histories. Only a
 * restore accepts the entire plan here; merge records the chosen slice below. */
export function planNodes(ctx: GraphContext): NodeReview[] {
	const { nodes, reservedNodes, receipt, incoming } = ctx;
	const local = definitions(ctx.local.nodes), source = definitions(incoming.nodes);
	const links = new Map<string, string>();
	for (const { id, linkTo } of ctx.links) {
		choice(ctx.mode === "merge" && source.has(id) && local.has(linkTo) && !links.has(id));
		links.set(id, linkTo);
	}
	const matches = new Map<string, string[]>();
	for (const { id, statement } of local.values()) {
		reservedNodes.add(id);
		const text = normalized(statement);
		if (!matches.has(text)) matches.set(text, []);
		matches.get(text)!.push(id);
	}
	for (const id of nodes.values()) reservedNodes.add(id);
	for (const id of Object.keys(ctx.local.positions?.positions ?? {})) reservedNodes.add(id);
	for (const { id } of Object.values(receipt.mappings)) {
		if (id.startsWith("n_") || id.startsWith("arg_")) reservedNodes.add(id);
	}

	const reviews: NodeReview[] = [];
	for (const row of source.values()) {
		const { id, name, statement } = row;
		const identity = definition(row), key = mappingKey("node", id, identity);
		const previous = receipt.mappings[key];
		let targetId = links.get(id);
		if (ctx.mode === "restore") {
			targetId = id;
			receipt.mappings[key] = { id, definition: identity };
		} else if (!targetId && previous) {
			const target = local.get(previous.id);
			// A missing target stays an unbound reference. A reused ID is
			// not proof that the learner linked to its current occupant.
			if (!target || definition(target) === previous.definition) targetId = previous.id;
			else ctx.warnings.push(`Previous graph target for ${id} has changed. Ignoring its old mapping.`);
		}
		if (!targetId) {
			const same = local.get(id);
			targetId = reservedNodes.has(id) && !(same && definition(same) === identity) ? fresh("n_", reservedNodes) : id;
		}
		nodes.set(id, targetId);
		reservedNodes.add(targetId);
		const suggestions = matches.get(normalized(statement)) ?? [];
		reviews.push({ id, name, statement, targetId, suggestions: suggestions.includes(id) ? suggestions.filter(other => other !== id) : suggestions });
	}
	if (ctx.mode === "restore") {
		for (const row of incoming.chains) receipt.mappings[chainReceipt(row, argument(row))] = { id: row.id };
	}
	return reviews;
}

function points(ctx: GraphContext, row: GraphNode | GraphChain): ProvenancePoint[] {
	return row.provenance.map(({ chatId, messageId }) => ({
		chatId: ctx.sources.get(chatId) ?? chatId,
		messageId: ctx.messages.get(chatId)?.get(messageId) ?? messageId,
	}));
}

// Compare raw assertions, not folded nodes. In particular a later phrasing
// on the same passage is independent evidence, as is a different passage.
const anchors = (row: GraphNode | GraphChain) => row.provenance.map(p => [p.chatId, p.messageId]);
const nodeEvidence = (row: GraphNode) => digest(JSON.stringify([row.id, row.name, row.statement, row.createdAt, row.aliases, anchors(row)]));
const chainEvidence = (row: GraphChain, key: string) => digest(JSON.stringify([key, row.createdAt, anchors(row)]));

export function mergeEvidence(ctx: GraphContext): Pick<ArchiveGraph, "nodes" | "chains" | "positions"> {
	const { local, incoming, receipt, reservedNodes } = ctx;
	if (!incoming.nodes.length && !incoming.chains.length) {
		const { nodes, chains, positions } = local;
		return positions ? { nodes, chains, positions } : { nodes, chains };
	}
	const nodes = [...local.nodes], chains = [...local.chains];
	const live = new Map<string, string>();
	const deleted = new Set<string>();
	const targets = definitions(local.nodes);
	const linked = new Set(ctx.links.map(link => link.id));
	const seenNodes = new Set(nodes.map(nodeEvidence));
	const seenChains = new Set<string>();
	if (ctx.syncChatId) {
		// A round trip trims other chats' provenance and mixed aliases. It
		// doesn't make a second assertion about the selected passage.
		const { graph } = sliceGraph(local, new Set([ctx.syncChatId]), new Set(), []);
		for (const row of graph.nodes) seenNodes.add(nodeEvidence(row));
		for (const row of graph.chains) seenChains.add(chainEvidence(row, argument(row)));
	}
	for (const row of incoming.nodes) {
		const id = ctx.nodes.get(row.id)!;
		if (deleted.has(row.id)) continue;
		if (!live.has(row.id)) {
			const identity = definition(row), key = mappingKey("node", row.id, identity);
			const previous = receipt.mappings[key];
			const target = targets.get(id);
			if (previous?.id === id && !target) {
				ctx.warnings.push(`Previously imported graph node ${row.id} was deleted. Skipping it and its arguments.`);
				deleted.add(row.id);
				continue;
			}
			const mapping: Mapping = { id, definition: target ? definition(target) : identity };
			if (linked.has(row.id) || (previous?.id === id && previous.linked)) mapping.linked = true;
			receipt.mappings[key] = mapping;
			live.set(row.id, id);
			// A bare dependency already represented by the destination must
			// not append the canonical statement as an alias of itself.
			if (target && mapping.definition === identity && !row.aliases.length && !row.provenance.length) continue;
		}
		const mapped = { ...row, id, provenance: points(ctx, row) };
		const hash = nodeEvidence(mapped);
		if (!seenNodes.has(hash)) {
			nodes.push(mapped);
			seenNodes.add(hash);
		}
	}

	const byArgument = new Map<string, string>();
	for (const row of chains) {
		const key = argument(row);
		if (!byArgument.has(key)) byArgument.set(key, row.id);
		seenChains.add(chainEvidence(row, key));
		reservedNodes.add(row.id);
	}
	for (const row of incoming.chains) {
		if (deleted.has(row.conclusion) || row.premises.some(id => deleted.has(id))) continue;
		const conclusion = live.get(row.conclusion);
		const premises = row.premises.map(id => live.get(id)!);
		choice(conclusion && premises.length && premises.every(id => id && id !== conclusion) && new Set(premises).size === premises.length);
		const key = chainKey(premises, conclusion), receiptKey = chainReceipt(row, key);
		let id = byArgument.get(key);
		if (!id) {
			if (receipt.mappings[receiptKey]) {
				ctx.warnings.push(`Previously imported graph argument ${row.id} was deleted. Skipping it.`);
				continue;
			}
			id = reservedNodes.has(row.id) ? fresh("arg_", reservedNodes) : row.id;
			reservedNodes.add(id);
			byArgument.set(key, id);
		}
		receipt.mappings[receiptKey] = { id };
		if (premises.length > 1) live.set(row.id, id);
		const mapped = { ...row, id, premises, conclusion, provenance: points(ctx, row) };
		const hash = chainEvidence(mapped, key);
		if (!seenChains.has(hash)) {
			chains.push(mapped);
			seenChains.add(hash);
		}
	}

	let positions = local.positions;
	if (incoming.positions) {
		for (const [source, point] of Object.entries(incoming.positions.positions)) {
			const id = live.get(source);
			if (!id || positions?.positions[id]) continue;
			if (positions === local.positions) {
				const updatedAt = positions && Date.parse(positions.updatedAt) > Date.parse(incoming.positions.updatedAt)
					? positions.updatedAt : incoming.positions.updatedAt;
				positions = { updatedAt, positions: { ...positions?.positions } };
			}
			positions!.positions[id] = point;
		}
	}
	return positions ? { nodes, chains, positions } : { nodes, chains };
}
