import type { Node } from 'web-tree-sitter';

export interface Edit {
	start: number;
	end: number;
	text: string;
}

export interface Planting {
	edits: Edit[];
	title: string;
	why: string;
}

export interface Operator {
	id: string;
	/** Syntax node types this operator looks at. */
	on: string[];
	plant(node: Node, source: string): Planting | null;
}

export const AUTH =
	/\b(auth\w*|permissions?|roles?|admin|owner\w*|token|session|allowed|forbidden|unauthori[sz]ed|verified|signature|csrf|can[A-Z]\w*|has(Access|Role|Permission)\w*|is(Admin|Owner|Auth\w*|Allowed|Verified)|has_\w*(access|role|perm\w*)|is_(admin|owner|authenticated|active|staff|superuser|allowed|verified))\b/i;

export const swap = (node: Node, text: string): Edit => ({
	start: node.startIndex,
	end: node.endIndex,
	text
});

/** Removes a statement and, when it stands alone on its lines, the lines too. */
export function cut(node: Node, source: string): Edit {
	let start = node.startIndex;
	let end = node.endIndex;
	while (start > 0 && /[ \t]/.test(source[start - 1]!)) start--;
	while (end < source.length && /[ \t;]/.test(source[end]!)) end++;
	const ownLine = (start === 0 || source[start - 1] === '\n') && /\r|\n|^$/.test(source[end] ?? '');
	if (!ownLine) return { start: node.startIndex, end: node.endIndex, text: '' };
	if (source[end] === '\r') end++;
	if (source[end] === '\n') end++;
	return { start, end, text: '' };
}

export function flipBoundary(op: string): string | null {
	return { '<': '<=', '<=': '<', '>': '>=', '>=': '>' }[op] ?? null;
}

/** The operator token of a binary expression, which has no field in some grammars. */
export function operatorToken(node: Node): Node | null {
	return node.children.find(c => c && !c.isNamed && c.type !== '(' && c.type !== ')') ?? null;
}

export const named = (node: Node): Node[] =>
	node.namedChildren.filter((c): c is Node => c !== null && c.type !== 'comment');
