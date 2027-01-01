import type { Node } from 'web-tree-sitter';
import {
	AUTH,
	cut,
	flipBoundary,
	named,
	operatorToken,
	swap,
	type Edit,
	type Operator,
	HOUSEKEEPING,
	sameWhenEqual,
	neverFalsy,
	takesAnyNumber
} from './types.ts';

const isExit = (block: Node | null): boolean => {
	const body = block ? named(block) : [];
	const last = body.at(-1);
	return (
		body.length <= 3 && (last?.type === 'return_statement' || last?.type === 'raise_statement')
	);
};
const calls = (node: Node): string => node.childForFieldName('function')?.text ?? '';
const method = (node: Node): Node | null => {
	const fn = node.childForFieldName('function');
	return fn?.type === 'attribute' ? fn.childForFieldName('attribute') : null;
};
const receiver = (node: Node): Node | null =>
	node.childForFieldName('function')?.childForFieldName('object') ?? null;
const args = (node: Node): Node[] => {
	const list = node.childForFieldName('arguments');
	return list?.type === 'argument_list' ? named(list) : [];
};
const inCondition = (node: Node): boolean => {
	for (let n = node.parent; n; n = n.parent) {
		if (n.type === 'if_statement' || n.type === 'while_statement' || n.type === 'elif_clause')
			return true;
		if (n.type.endsWith('statement') || n.type === 'block') return false;
	}
	return false;
};

/** Whether a later line changes the value that `name` holds. Without that, sharing it is harmless. */
const isChanged = (code: string, name: string): boolean =>
	new RegExp(
		`\\b${name}(\\.(append|extend|insert|add|update|setdefault|pop|popitem|remove|discard|clear|sort|reverse)\\(|\\[[^\\]]*\\]\\s*[-+*/|]?=(?!=))|\\bdel ${name}\\[`
	).test(code);

/** Python needs something left in a block, so the only statement becomes `pass`. */
const drop = (node: Node, source: string): Edit =>
	node.parent && named(node.parent).length === 1 ? swap(node, 'pass') : cut(node, source);

export const pythonOperators: Operator[] = [
	{
		id: 'auth-guard-removed',
		on: ['if_statement'],
		plant(node, source) {
			const condition = node.childForFieldName('condition')?.text ?? '';
			const body = node.childForFieldName('consequence');
			if (node.childForFieldName('alternative') || !isExit(body) || node.parent?.type !== 'block')
				return null;
			if (!AUTH.test(condition) && !AUTH.test(body!.text)) return null;
			return {
				edits: [drop(node, source)],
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
			if (node.childForFieldName('alternative') || !isExit(body) || node.parent?.type !== 'block')
				return null;
			if (!/\braise\b/.test(body!.text) || AUTH.test(condition) || AUTH.test(body!.text))
				return null;
			return {
				edits: [drop(node, source)],
				title: 'Validation removed',
				why: `Input matching \`${condition}\` used to be rejected and is now processed.`
			};
		}
	},
	{
		id: 'logic-flipped',
		on: ['boolean_operator'],
		plant(node) {
			const op = operatorToken(node);
			if (!op || !inCondition(node)) return null;
			const next = op.type === 'and' ? 'or' : 'and';
			return {
				edits: [swap(op, next)],
				title: `\`${op.type}\` became \`${next}\` in a condition`,
				why: `The branch now runs for the wrong inputs: whenever only one side of \`${node.text}\` is true.`
			};
		}
	},
	{
		id: 'boundary-shifted',
		on: ['comparison_operator'],
		plant(node) {
			const op = operatorToken(node);
			const next = op && flipBoundary(op.type);
			if (
				!op ||
				!next ||
				HOUSEKEEPING.test(node.text) ||
				sameWhenEqual(node) ||
				named(node).length !== 2
			)
				return null;
			return {
				edits: [swap(op, next)],
				title: `Boundary moved from \`${op.type}\` to \`${next}\``,
				why: `Wrong result exactly when both sides of \`${node.text}\` are equal.`
			};
		}
	},
	{
		id: 'await-dropped',
		on: ['await'],
		plant(node) {
			const inner = named(node)[0];
			if (node.parent?.type !== 'expression_statement' || !inner) return null;
			return {
				edits: [swap(node, inner.text)],
				title: 'Missing `await`',
				why: 'The coroutine is created but never runs.'
			};
		}
	},
	{
		id: 'error-swallowed',
		on: ['except_clause'],
		plant(node, source) {
			const body = node.namedChildren.find(c => c?.type === 'block');
			const last = body && named(body).at(-1);
			if (last?.type !== 'raise_statement') return null;
			return {
				edits: [drop(last, source)],
				title: 'Exception swallowed',
				why: 'The failure no longer reaches the caller, which carries on as if it had succeeded.'
			};
		}
	},
	{
		id: 'failures-ignored',
		on: ['call'],
		plant(node) {
			if (calls(node) !== 'asyncio.gather' || node.text.includes('return_exceptions')) return null;
			if (node.parent?.type !== 'await' || node.parent.parent?.type !== 'expression_statement')
				return null;
			const last = args(node).at(-1);
			if (!last) return null;
			return {
				edits: [{ start: last.endIndex, end: last.endIndex, text: ', return_exceptions=True' }],
				title: '`gather` hides exceptions',
				why: 'When one of the tasks fails, nobody finds out.'
			};
		}
	},
	{
		id: 'zero-treated-as-missing',
		on: ['conditional_expression'],
		plant(node) {
			const [value, test, fallback] = named(node);
			if (!value || !fallback || test?.text !== `${value.text} is not None`) return null;
			if (/^(0|''|""|False|None|\[\]|\{\})$/.test(fallback.text)) return null;
			return {
				edits: [swap(node, `${value.text} or ${fallback.text}`)],
				title: '`is not None` became `or`',
				why: `A legitimate 0, False or empty value is replaced by \`${fallback.text}\`.`
			};
		}
	},
	{
		id: 'truthiness-check',
		on: ['comparison_operator'],
		plant(node, source) {
			const [left, right] = named(node);
			if (!left || right?.type !== 'none' || !/\bis not None$/.test(node.text)) return null;
			if (!inCondition(node) || neverFalsy(left.text, source, 'match|search|fullmatch'))
				return null;
			return {
				edits: [swap(node, left.text)],
				title: 'None check became a truthiness check',
				why: `\`${left.text}\` being 0, False or empty now counts as missing.`
			};
		}
	},
	{
		id: 'mutable-default',
		on: ['function_definition'],
		plant(node, source) {
			const body = node.childForFieldName('body');
			const parameters = node.childForFieldName('parameters');
			if (!body || !parameters || named(body).length < 2) return null;
			for (const statement of named(body)) {
				const match = /^if (\w+) is None:\s*\1 = (\[\]|\{\}|list\(\)|dict\(\)|set\(\))$/.exec(
					statement.text
				);
				if (!match) continue;
				const parameter = named(parameters).find(
					p => p.childForFieldName('name')?.text === match[1]
				);
				const value = parameter?.childForFieldName('value');
				if (value?.type !== 'none' || !isChanged(body.text, match[1]!)) continue;
				return {
					edits: [swap(value, match[2]!), cut(statement, source)],
					title: 'Mutable default argument',
					why: `Every call shares the same \`${match[1]}\`, so data leaks from one call to the next.`
				};
			}
			return null;
		}
	},
	{
		id: 'shared-state-mutated',
		on: ['call'],
		plant(node, source) {
			const title = 'Works on the original, not a copy';
			const why = 'Later changes leak back into the caller’s data.';
			const only = args(node)[0];
			if (/^(copy\.)?deepcopy$/.test(calls(node)) && only)
				return { edits: [swap(node, only.text)], title, why };
			const target = receiver(node);
			if (method(node)?.text !== 'copy' || args(node).length || !target) return null;
			const name =
				node.parent?.type === 'assignment' && node.parent.childForFieldName('left')?.text;
			let scope: Node | null = node;
			while (scope && scope.type !== 'function_definition') scope = scope.parent;
			if (!name || !scope || !isChanged(source.slice(node.endIndex, scope.endIndex), name))
				return null;
			return { edits: [swap(node, target.text)], title, why };
		}
	},
	{
		id: 'wrong-time-unit',
		on: ['binary_operator'],
		plant(node) {
			const op = operatorToken(node)?.type;
			const left = node.childForFieldName('left');
			const right = node.childForFieldName('right')?.text ?? '';
			if (!left || !/^(1_?000|60|3600)$/.test(right) || (op !== '*' && op !== '/')) return null;
			return {
				edits: [swap(node, left.text)],
				title: 'Time unit conversion dropped',
				why: `\`${node.text}\` is now off by a factor of ${right}.`
			};
		}
	},
	{
		id: 'lock-removed',
		on: ['with_statement'],
		plant(node, source) {
			const clause = node.namedChildren.find(c => c?.type === 'with_clause');
			const body = node.childForFieldName('body');
			if (!clause || !body || named(clause).length !== 1 || / as /.test(clause.text)) return null;
			if (!/lock|mutex|semaphore|atomic|transaction/i.test(clause.text)) return null;
			if (/"""|'''/.test(body.text)) return null;
			const outer = ' '.repeat(node.startPosition.column);
			const inner = body.startPosition.column;
			if (body.startPosition.row === node.startPosition.row) return null;
			if (source.slice(0, node.startIndex).split('\n').at(-1)!.includes('\t')) return null;
			const lines = body.text.split('\n').map((line, i) => (i ? outer + line.slice(inner) : line));
			return {
				edits: [swap(node, lines.map(l => l.trimEnd()).join('\n'))],
				title: 'Lock or transaction removed',
				why: `Without \`${clause.text}\`, parallel calls interleave and half-finished work can stay behind.`
			};
		}
	},
	{
		id: 'arguments-swapped',
		on: ['call'],
		plant(node, source) {
			const list = args(node);
			const name = method(node)?.text ?? calls(node);
			if (
				/^(max|min|hypot|gcd|add|multiply|distance|swap|cast|TypeVar|NewType|isinstance|issubclass|getattr|hasattr|setattr|print|isclose|debug|info|warning|error|join|zip|union|suppress)$/.test(
					name
				) ||
				takesAnyNumber(name, source)
			)
				return null;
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
		on: ['string'],
		plant(node) {
			const parts = named(node).filter(n => n.type === 'interpolation');
			const last = parts.at(-1);
			const label =
				node.parent?.childForFieldName('left')?.text ??
				node.parent?.parent?.childForFieldName('function')?.text ??
				'';
			if (parts.length < 2 || !last || !/key|cache/i.test(label)) return null;
			return {
				edits: [{ start: parts.at(-2)!.endIndex, end: last.endIndex, text: '' }],
				title: 'Cache key lost a component',
				why: `Entries that differ only in \`${last.text.slice(1, -1)}\` now collide.`
			};
		}
	},
	{
		id: 'local-time',
		on: ['call'],
		plant(node) {
			const list = node.childForFieldName('arguments');
			if (!/\bdatetime\.now$/.test(calls(node)) || !list) return null;
			if (!/^\((tz=)?((datetime\.)?timezone\.utc|UTC|datetime\.UTC)\)$/.test(list.text))
				return null;
			return {
				edits: [swap(list, '()')],
				title: 'UTC became local time',
				why: 'The result depends on the server’s time zone and cannot be compared with aware datetimes.'
			};
		}
	},
	{
		id: 'sql-injection',
		on: ['call'],
		plant(node) {
			const [sql, params, extra] = args(node);
			if (sql?.type !== 'string' || !params || extra || !/^["'][^"']/.test(sql.text)) return null;
			if (params.type !== 'tuple' && params.type !== 'list') return null;
			const values = named(params);
			const holes = sql.text.match(/%s|\?/g);
			if (!/\b(select|insert|update|delete)\b/i.test(sql.text) || /[{}]/.test(sql.text))
				return null;
			if (values.length !== 1 || holes?.length !== 1 || /["']/.test(values[0]!.text)) return null;
			const body = sql.text.slice(1, -1).replace(holes[0]!, () => `'{${values[0]!.text}}'`);
			if (body.includes('"')) return null;
			return {
				edits: [{ start: sql.startIndex, end: params.endIndex, text: `f"${body}"` }],
				title: 'SQL built from raw input',
				why: `\`${values[0]!.text}\` goes into the query unescaped, which allows SQL injection.`
			};
		}
	},
	{
		id: 'off-by-one',
		on: ['binary_operator'],
		plant(node) {
			const op = operatorToken(node)?.type;
			const left = node.childForFieldName('left');
			if (!left || node.childForFieldName('right')?.text !== '1' || (op !== '+' && op !== '-'))
				return null;
			const call = node.parent?.parent;
			const ranged = call?.type === 'call' && calls(call) === 'range';
			if (!ranged && node.parent?.type !== 'slice' && node.parent?.type !== 'subscript')
				return null;
			return {
				edits: [swap(node, left.text)],
				title: 'Off by one',
				why: `\`${node.text}\` lost its \`${op} 1\`, so the edge element is wrong.`
			};
		}
	},
	{
		id: 'some-every-mixed-up',
		on: ['call'],
		plant(node) {
			const fn = node.childForFieldName('function');
			const next = fn && { any: 'all', all: 'any' }[fn.text];
			if (!fn || !next) return null;
			return {
				edits: [swap(fn, next)],
				title: `\`${fn.text}\` became \`${next}\``,
				why: 'Wrong for lists where only part of the items match, and for empty lists.'
			};
		}
	},
	{
		id: 'protection-disabled',
		on: ['keyword_argument'],
		plant(node) {
			const key = node.childForFieldName('name')?.text ?? '';
			const value = node.childForFieldName('value');
			if (
				value?.type !== 'true' ||
				!/^(verify|httponly|secure|autoescape|check_hostname|strict|check)$/.test(key)
			)
				return null;
			return {
				edits: [swap(value, 'False')],
				title: `\`${key}\` turned off`,
				why: `The protection that \`${key}=True\` gave is gone, and nothing visibly breaks.`
			};
		}
	},
	{
		id: 'regex-unanchored',
		on: ['call'],
		plant(node) {
			const name = method(node);
			if (name?.text !== 'fullmatch') return null;
			return {
				edits: [swap(name, 'match')],
				title: '`fullmatch` became `match`',
				why: 'A valid beginning followed by anything at all now passes.'
			};
		}
	},
	{
		id: 'default-dropped',
		on: ['call'],
		plant(node) {
			const [key, fallback, extra] = args(node);
			if (method(node)?.text !== 'get' || key?.type !== 'string' || !fallback || extra) return null;
			if (fallback.type === 'keyword_argument' || fallback.type === 'none') return null;
			return {
				edits: [{ start: key.endIndex, end: fallback.endIndex, text: '' }],
				title: 'Default value dropped',
				why: `When ${key.text} is absent the result is None instead of \`${fallback.text}\`.`
			};
		}
	},
	{
		id: 'normalization-dropped',
		on: ['call'],
		plant(node) {
			const name = method(node)?.text ?? '';
			const target = receiver(node);
			if (!/^(strip|lower|upper|casefold)$/.test(name) || args(node).length || !target) return null;
			return {
				edits: [swap(node, target.text)],
				title: `\`.${name}()\` dropped`,
				why: 'Values that differ only in case or whitespace no longer match.'
			};
		}
	}
];
