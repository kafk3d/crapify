import type { Node } from 'web-tree-sitter';
import {
	AUTH,
	cut,
	flipBoundary,
	named,
	operatorToken,
	swap,
	type Operator,
	HOUSEKEEPING,
	sameWhenEqual,
	neverFalsy,
	takesAnyNumber
} from './types.ts';

const isExit = (node: Node | null): boolean => {
	if (!node) return false;
	if (node.type === 'return_statement' || node.type === 'throw_statement') return true;
	const body = node.type === 'statement_block' ? named(node) : [];
	return body.length > 0 && body.length <= 3 && isExit(body.at(-1)!);
};

const ORDER = new Set(['<', '<=', '>', '>=']);
/** `i`, `i + 2` or `n - 1` as a name and what is added to it. */
const shifted = (text: string): [name: string, by: number] | null => {
	const m = /^([\w$.]+?)(?:\s*([+-])\s*(\d+))?$/.exec(text);
	return m && [m[1]!, m[3] ? Number(m[2] + m[3]) : 0];
};

/**
 * `i < n && list[i] < x`: one step further reads past the end of the list. That gives undefined, no
 * comparison with it is true, and so the condition ends as before. The same goes for
 * `i > 0 && list[i - 1] > x`. Taken to hold for a limit by any name, as it mostly is the length.
 */
const readsPastTheEnd = (node: Node): boolean => {
	const op = operatorToken(node)?.type;
	let [index, limit] = [node.childForFieldName('left'), node.childForFieldName('right')];
	if (op === '>' && !/^-?\d+$/.test(limit?.text ?? '')) [index, limit] = [limit, index];
	else if (op !== '<' && op !== '>') return false;
	if (index?.type !== 'identifier' || !limit) return false;
	const down = op === '>' && /^-?\d+$/.test(limit.text);
	const end = down ? null : shifted(limit.text);
	if (!down && !end) return false;

	// What is asked right after it in the same chain of `&&`.
	const isAnd = (n: Node | null) =>
		n?.type === 'binary_expression' && operatorToken(n)?.type === '&&';
	let at = node;
	while (isAnd(at.parent) && at.parent!.childForFieldName('right')?.id === at.id) at = at.parent!;
	if (!isAnd(at.parent)) return false;
	let next = at.parent!.childForFieldName('right');
	while (isAnd(next)) next = next!.childForFieldName('left');
	if (next?.type !== 'binary_expression' || !ORDER.has(operatorToken(next)!.type)) return false;

	return [next.childForFieldName('left'), next.childForFieldName('right')].some(side => {
		if (side?.type !== 'subscript_expression') return false;
		const list = side.childForFieldName('object')!.text;
		const place = side.childForFieldName('index')!;
		// `at(i)` lies as far out as `i` does.
		const inner = place.type === 'call_expression' ? args(place) : [place];
		const read = inner.length === 1 ? shifted(inner[0]!.text) : null;
		if (read?.[0] !== index!.text) return false;
		if (down) return place.type !== 'call_expression' && Number(limit!.text) + read[1] < 0;
		const [name, by] = end!;
		return (!name.endsWith('.length') || name === `${list}.length`) && by + read[1] >= 0;
	});
};

/** `x.name(...)` → the property node, for a call expression. */
const method = (node: Node): Node | null => {
	const fn = node.childForFieldName('function');
	return fn?.type === 'member_expression' ? fn.childForFieldName('property') : null;
};
const receiver = (node: Node): Node | null =>
	node.childForFieldName('function')?.childForFieldName('object') ?? null;
const args = (node: Node): Node[] => {
	const list = node.childForFieldName('arguments');
	return list?.type === 'arguments' ? named(list) : [];
};
const inCondition = (node: Node): boolean => {
	for (let n = node.parent; n; n = n.parent) {
		if (n.type === 'if_statement' || n.type === 'while_statement') return true;
		if (n.type.endsWith('statement') || n.type.endsWith('declaration')) return false;
	}
	return false;
};

/** Reordering an array that this function has just built harms nobody. */
const isShared = (value: Node): boolean => {
	if (value.type !== 'identifier') return value.type === 'member_expression';
	const declared = new RegExp(`\\b(const|let|var)\\s+${value.text.replace(/\$/g, '\\$&')}\\b`);
	let scope: Node | null = value;
	while (scope && !/function|method_definition/.test(scope.type)) scope = scope.parent;
	return !scope || !declared.test(scope.text);
};

const CLEANUP =
	/^(clearTimeout|clearInterval|removeEventListener|removeListener|off|abort|close|release|unsubscribe|dispose|disconnect|destroy|unlock|rollback|unobserve|cancelAnimationFrame)$/;
const OBJECT_OR_NULL = 'getPrototypeOf|exec|match|querySelector|getElementById|closest|getContext';
const SYMMETRIC =
	/^(max|min|equal|equals|isEqual|deepEqual|is|hypot|gcd|add|multiply|distance|swap|log|debug|info|warn|error|cn|clsx|push|concat|union)$/i;

export const jsOperators: Operator[] = [
	{
		id: 'auth-guard-removed',
		on: ['if_statement'],
		plant(node, source) {
			const condition = node.childForFieldName('condition')?.text ?? '';
			const body = node.childForFieldName('consequence');
			if (node.childForFieldName('alternative') || !isExit(body)) return null;
			if (node.parent?.type !== 'statement_block') return null;
			if (!AUTH.test(condition) && !AUTH.test(body!.text)) return null;
			return {
				edits: [cut(node, source)],
				title: 'Access check removed',
				why: `Nothing enforces \`${condition}\` any more, so callers who should be stopped get through.`
			};
		}
	},
	{
		id: 'validation-removed',
		on: ['if_statement'],
		plant(node, source) {
			const condition = node.childForFieldName('condition')?.text ?? '';
			const body = node.childForFieldName('consequence');
			if (node.childForFieldName('alternative') || !isExit(body)) return null;
			if (node.parent?.type !== 'statement_block' || !/\bthrow\b/.test(body!.text)) return null;
			if (AUTH.test(condition) || AUTH.test(body!.text)) return null;
			return {
				edits: [cut(node, source)],
				title: 'Validation removed',
				why: `Input matching \`${condition}\` used to be rejected and is now processed.`
			};
		}
	},
	{
		id: 'logic-flipped',
		on: ['binary_expression'],
		plant(node) {
			const op = operatorToken(node);
			if (!op || (op.type !== '&&' && op.type !== '||') || !inCondition(node)) return null;
			const next = op.type === '&&' ? '||' : '&&';
			return {
				edits: [swap(op, next)],
				title: `\`${op.type}\` became \`${next}\` in a condition`,
				why: `The branch now runs for the wrong inputs: whenever only one side of \`${node.text}\` is true.`
			};
		}
	},
	{
		id: 'boundary-shifted',
		on: ['binary_expression'],
		plant(node) {
			const op = operatorToken(node);
			const next = op && flipBoundary(op.type);
			if (!op || !next || HOUSEKEEPING.test(node.text) || sameWhenEqual(node)) return null;
			if (readsPastTheEnd(node)) return null;
			return {
				edits: [swap(op, next)],
				title: `Boundary moved from \`${op.type}\` to \`${next}\``,
				why: `Wrong result exactly when both sides of \`${node.text}\` are equal.`
			};
		}
	},
	{
		id: 'await-dropped',
		on: ['await_expression'],
		plant(node) {
			if (node.parent?.type !== 'expression_statement') return null;
			const inner = named(node)[0];
			if (!inner) return null;
			return {
				edits: [swap(node, inner.text)],
				title: 'Missing `await`',
				why: 'Execution continues before this finishes, and a failure becomes an unhandled rejection.'
			};
		}
	},
	{
		id: 'error-swallowed',
		on: ['catch_clause'],
		plant(node, source) {
			const body = node.childForFieldName('body');
			const last = body && named(body).at(-1);
			if (last?.type !== 'throw_statement') return null;
			return {
				edits: [cut(last, source)],
				title: 'Error swallowed',
				why: 'The failure no longer reaches the caller, which carries on as if it had succeeded.'
			};
		}
	},
	{
		id: 'failures-ignored',
		on: ['member_expression'],
		plant(node) {
			if (node.text !== 'Promise.all') return null;
			const awaited = node.parent?.parent;
			if (awaited?.type !== 'await_expression') return null;
			if (awaited.parent?.type !== 'expression_statement') return null;
			return {
				edits: [swap(node, 'Promise.allSettled')],
				title: '`Promise.all` became `Promise.allSettled`',
				why: 'When one of the tasks fails, nobody finds out.'
			};
		}
	},
	{
		id: 'zero-treated-as-missing',
		on: ['binary_expression'],
		plant(node) {
			const op = operatorToken(node);
			const right = node.childForFieldName('right');
			if (op?.type !== '??' || !right) return null;
			if (/^(0|''|""|``|false|null|undefined|\[\]|\{\})$/.test(right.text)) return null;
			if (!['number', 'string', 'true', 'identifier', 'member_expression'].includes(right.type))
				return null;
			if (node.parent?.type === 'binary_expression') return null;
			return {
				edits: [swap(op, '||')],
				title: '`??` became `||`',
				why: `A legitimate 0, false or empty string is replaced by \`${right.text}\`.`
			};
		}
	},
	{
		id: 'truthiness-check',
		on: ['binary_expression'],
		plant(node, source) {
			const op = operatorToken(node);
			const left = node.childForFieldName('left');
			const right = node.childForFieldName('right')?.text;
			if (!left || !inCondition(node)) return null;
			if (op?.type !== '!==' && op?.type !== '!=') return null;
			if (right !== 'undefined' && right !== 'null') return null;
			if (left.type !== 'identifier' && left.type !== 'member_expression') return null;
			if (neverFalsy(left.text, source, OBJECT_OR_NULL)) return null;
			return {
				edits: [swap(node, left.text)],
				title: 'Null check became a truthiness check',
				why: `\`${left.text}\` being 0, false or an empty string now counts as missing.`
			};
		}
	},
	{
		id: 'shared-state-mutated',
		on: ['call_expression'],
		plant(node) {
			const prop = method(node);
			const target = receiver(node);
			if (!prop || !target) return null;
			const plain = { toSorted: 'sort', toReversed: 'reverse' }[prop.text];
			const why = 'The caller’s array is reordered in place, so other code sees it change.';
			const title = 'Works on the original array, not a copy';
			if (plain && isShared(target)) return { edits: [swap(prop, plain)], title, why };
			if (!/^(sort|reverse|splice)$/.test(prop.text)) return null;
			if (target.type === 'array') {
				const [only, extra] = named(target);
				const inner = only?.type === 'spread_element' && !extra ? named(only)[0] : null;
				if (!inner || !isShared(inner)) return null;
				return { edits: [swap(target, inner.text)], title, why };
			}
			if (
				target.type === 'call_expression' &&
				method(target)?.text === 'slice' &&
				!args(target).length &&
				isShared(receiver(target)!)
			)
				return { edits: [swap(target, receiver(target)!.text)], title, why };
			return null;
		}
	},
	{
		id: 'wrong-time-unit',
		on: ['binary_expression'],
		plant(node) {
			const op = operatorToken(node);
			const left = node.childForFieldName('left');
			const right = node.childForFieldName('right');
			if (!left || !right || !/^1_?000$/.test(right.text)) return null;
			if (op?.type !== '*' && op?.type !== '/') return null;
			return {
				edits: [swap(node, left.text)],
				title: 'Seconds and milliseconds mixed up',
				why: `\`${node.text}\` is now off by a factor of 1000.`
			};
		}
	},
	{
		id: 'cleanup-removed',
		on: ['call_expression'],
		plant(node, source) {
			const name = method(node)?.text ?? node.childForFieldName('function')?.text ?? '';
			if (!CLEANUP.test(name)) return null;
			const awaited = node.parent?.type === 'await_expression' ? node.parent : node;
			const statement = awaited.parent;
			if (statement?.type !== 'expression_statement') return null;
			if (statement.parent?.type !== 'statement_block') return null;
			return {
				edits: [cut(statement, source)],
				title: `Missing \`${name}\``,
				why: 'The timer, listener or handle is never released and piles up over time.'
			};
		}
	},
	{
		id: 'arguments-swapped',
		on: ['call_expression'],
		plant(node, source) {
			const list = args(node);
			const name = method(node)?.text ?? node.childForFieldName('function')?.text ?? '';
			if (SYMMETRIC.test(name) || takesAnyNumber(name, source)) return null;
			for (let i = 0; i + 1 < list.length; i++) {
				const [a, b] = [list[i]!, list[i + 1]!];
				if (a.type !== 'identifier' || b.type !== 'identifier' || a.text === b.text) continue;
				return {
					edits: [swap(a, b.text), swap(b, a.text)],
					title: `Arguments of \`${name}\` swapped`,
					why: `\`${a.text}\` and \`${b.text}\` each arrive in the other’s place.`
				};
			}
			return null;
		}
	},
	{
		id: 'cache-key-incomplete',
		on: ['template_string'],
		plant(node, source) {
			const parts = named(node).filter(n => n.type === 'template_substitution');
			const last = parts.at(-1);
			const owner = node.parent;
			const label =
				owner?.childForFieldName('name')?.text ??
				owner?.childForFieldName('key')?.text ??
				owner?.parent?.childForFieldName('function')?.text ??
				'';
			if (parts.length < 2 || !last || !/key|cache/i.test(label)) return null;
			const previous = parts.at(-2)!;
			return {
				edits: [{ start: previous.endIndex, end: last.endIndex, text: '' }],
				title: 'Cache key lost a component',
				why: `Entries that differ only in \`${source.slice(last.startIndex + 2, last.endIndex - 1)}\` now collide.`
			};
		}
	},
	{
		id: 'local-time',
		on: ['property_identifier'],
		plant(node) {
			if (!/^[gs]etUTC[A-Z]/.test(node.text)) return null;
			return {
				edits: [swap(node, node.text.replace('UTC', ''))],
				title: 'UTC became local time',
				why: 'The result depends on the server’s time zone and shifts by a day near midnight.'
			};
		}
	},
	{
		id: 'sql-injection',
		on: ['call_expression'],
		plant(node) {
			const [sql, params, extra] = args(node);
			if (sql?.type !== 'string' || params?.type !== 'array' || extra) return null;
			const values = named(params);
			const holes = sql.text.match(/\$1\b|\?/g);
			if (!/\b(select|insert|update|delete)\b/i.test(sql.text)) return null;
			if (values.length !== 1 || holes?.length !== 1 || sql.text.includes('`')) return null;
			const body = sql.text.slice(1, -1).replace(holes[0]!, () => `'\${${values[0]!.text}}'`);
			return {
				edits: [{ start: sql.startIndex, end: params.endIndex, text: `\`${body}\`` }],
				title: 'SQL built from raw input',
				why: `\`${values[0]!.text}\` goes into the query unescaped, which allows SQL injection.`
			};
		}
	},
	{
		id: 'null-access',
		on: ['member_expression'],
		plant(node) {
			const chain = node.childForFieldName('optional_chain');
			const object = node.childForFieldName('object');
			if (!chain || !object) return null;
			return {
				edits: [swap(chain, '.')],
				title: '`?.` became `.`',
				why: `Crashes when \`${object.text}\` is null or undefined.`
			};
		}
	},
	{
		id: 'off-by-one',
		on: ['binary_expression'],
		plant(node) {
			const op = operatorToken(node);
			const left = node.childForFieldName('left');
			if (node.childForFieldName('right')?.text !== '1' || !left) return null;
			if (op?.type !== '+' && op?.type !== '-') return null;
			const call = node.parent?.parent;
			const indexed = node.parent?.type === 'subscript_expression';
			const sliced =
				call?.type === 'call_expression' &&
				/^(slice|substring|splice|at|charAt)$/.test(method(call)?.text ?? '');
			if (!indexed && !sliced) return null;
			return {
				edits: [swap(node, left.text)],
				title: 'Off by one',
				why: `\`${node.text}\` lost its \`${op.type} 1\`, so the wrong element is read at the edge.`
			};
		}
	},
	{
		id: 'case-falls-through',
		on: ['break_statement'],
		plant(node, source) {
			const parent = node.parent;
			const owner = parent?.type === 'statement_block' ? parent.parent : parent;
			if (owner?.type !== 'switch_case' || !owner.nextNamedSibling) return null;
			return {
				edits: [cut(node, source)],
				title: 'Missing `break`',
				why: 'This case also runs the next one.'
			};
		}
	},
	{
		id: 'some-every-mixed-up',
		on: ['call_expression'],
		plant(node) {
			const prop = method(node);
			const next = prop && { some: 'every', every: 'some' }[prop.text];
			if (!prop || !next) return null;
			return {
				edits: [swap(prop, next)],
				title: `\`${prop.text}\` became \`${next}\``,
				why: 'Wrong for lists where only part of the items match, and for empty lists.'
			};
		}
	},
	{
		id: 'protection-disabled',
		on: ['pair'],
		plant(node) {
			const key = node.childForFieldName('key')?.text.replace(/['"]/g, '') ?? '';
			const value = node.childForFieldName('value');
			if (
				value?.type !== 'true' ||
				!/^(httpOnly|secure|rejectUnauthorized|escape|sanitize|strict)$/.test(key)
			)
				return null;
			return {
				edits: [swap(value, 'false')],
				title: `\`${key}\` turned off`,
				why: `The protection that \`${key}: true\` gave is gone, and nothing visibly breaks.`
			};
		}
	},
	{
		id: 'regex-unanchored',
		on: ['regex_pattern'],
		plant(node) {
			if (!/^\^.+[^\\]\$$/.test(node.text) || node.text.includes('|')) return null;
			return {
				edits: [swap(node, node.text.slice(0, -1))],
				title: 'Pattern no longer checks the end',
				why: 'A valid beginning followed by anything at all now passes.'
			};
		}
	},
	{
		id: 'stale-closure',
		on: ['call_expression'],
		plant(node) {
			const name = node.childForFieldName('function')?.text ?? '';
			const deps = args(node)[1];
			if (!/^(React\.)?use(Effect|Memo|Callback|LayoutEffect)$/.test(name)) return null;
			const items = deps?.type === 'array' ? named(deps) : [];
			const last = items.at(-1);
			if (!last) return null;
			const start = items.at(-2)?.endIndex ?? last.startIndex;
			return {
				edits: [{ start, end: last.endIndex, text: '' }],
				title: 'Dependency missing from a hook',
				why: `The hook keeps using an old value of \`${last.text}\` after it changes.`
			};
		}
	},
	{
		id: 'normalization-dropped',
		on: ['call_expression'],
		plant(node) {
			const prop = method(node)?.text ?? '';
			const target = receiver(node);
			if (!/^(trim|toLowerCase|toUpperCase|normalize)$/.test(prop) || args(node).length || !target)
				return null;
			if (node.childForFieldName('function')?.childForFieldName('optional_chain')) return null;
			return {
				edits: [swap(node, target.text)],
				title: `\`.${prop}()\` dropped`,
				why: 'Values that differ only in case or whitespace no longer match.'
			};
		}
	}
];
