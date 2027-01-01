import type { Node } from 'web-tree-sitter';
import {
	cut,
	flipBoundary,
	HOUSEKEEPING,
	named,
	operatorToken,
	sameWhenEqual,
	swap,
	type Edit,
	type Operator,
	type Planting
} from './types.ts';

const AUTHORITY = /\bis_multiplayer_authority\b|\bis_server\b|\bget_remote_sender_id\b/;
const FREED = /\bis_instance_valid\b|\bis_queued_for_deletion\b|\bis_inside_tree\b|[!=]= null\b/;

const callee = (node: Node): string => node.child(0)?.text ?? '';
const args = (node: Node): Node[] => {
	const list = node.childForFieldName('arguments');
	return list ? named(list) : [];
};

/** Code outside of functions runs on load, where nothing can tell which test got there. */
const inFunction = (node: Node): boolean => {
	for (let n = node.parent; n; n = n.parent) if (n.type === 'body' && !isClass(n)) return true;
	return false;
};
const isClass = (body: Node): boolean => body.parent?.type === 'class_definition';

/** What is printed or only checked while developing is no part of the game. */
const isTalk = (node: Node): boolean => {
	for (let n: Node | null = node; n && n.type !== 'body'; n = n.parent)
		if (
			(n.type === 'call' &&
				/^(print\w*|push_error|push_warning|printerr|assert)$/.test(callee(n))) ||
			n.type === 'assert_statement'
		)
			return true;
	return false;
};

const inCondition = (node: Node): boolean => {
	for (let n: Node | null = node; n?.parent; n = n.parent) {
		if (/^(if_statement|elif_clause|while_statement)$/.test(n.parent.type))
			return n.parent.childForFieldName('condition')?.id === n.id;
		if (n.parent.type === 'body') return false;
	}
	return false;
};

/** GDScript needs something left in a block, so the only statement becomes `pass`. */
const drop = (node: Node, source: string): Edit =>
	node.parent && named(node.parent).length === 1 ? swap(node, 'pass') : cut(node, source);

/** The last call of a chain, when it is the whole statement: `a.b.queue_free()`. */
const lastCall = (statement: Node): Node | null => {
	const only = named(statement)[0];
	const last = only?.type === 'attribute' ? named(only).at(-1) : only;
	return last && /^(attribute_call|call)$/.test(last.type) ? last : null;
};

/** Removes `.name(…)` from the end of its chain. */
const unchain = (node: Node): Edit | null => {
	const before = node.previousNamedSibling;
	if (node.parent?.type !== 'attribute' || !before || node.nextNamedSibling) return null;
	return { start: before.endIndex, end: node.endIndex, text: '' };
};

const functionOf = (node: Node): Node | null => {
	for (let n = node.parent; n; n = n.parent)
		if (/^(function|constructor)_definition$/.test(n.type)) return n;
	return null;
};

function guard(
	node: Node,
	source: string,
	fits: (condition: string) => boolean,
	title: string,
	why: (condition: string) => string
): Planting | null {
	const condition = node.childForFieldName('condition')?.text ?? '';
	const body = node.childForFieldName('body');
	const statements = body ? named(body) : [];
	if (node.childForFieldName('alternative') || !statements.length || statements.length > 3)
		return null;
	if (!/^(return|continue)_statement$/.test(statements.at(-1)!.type) || !fits(condition))
		return null;
	return { edits: [drop(node, source)], title, why: why(condition) };
}

const catalog: Operator[] = [
	{
		id: 'auth-guard-removed',
		on: ['if_statement'],
		plant: (node, source) =>
			guard(
				node,
				source,
				c => AUTHORITY.test(c),
				'Authority check removed',
				c => `Nothing enforces \`${c}\` any more, so a peer can change what is not its own.`
			)
	},
	{
		id: 'freed-object-check-removed',
		on: ['if_statement'],
		plant: (node, source) =>
			guard(
				node,
				source,
				c => FREED.test(c) && !AUTHORITY.test(c),
				'Check for a missing object removed',
				c => `\`${c}\` used to stop here. Now the code goes on with an object that is gone.`
			)
	},
	{
		id: 'early-exit-removed',
		on: ['if_statement'],
		plant: (node, source) =>
			guard(
				node,
				source,
				c => !FREED.test(c) && !AUTHORITY.test(c),
				'Early exit removed',
				c => `The code after \`${c}\` now runs in that case as well.`
			)
	},
	{
		id: 'logic-flipped',
		on: ['binary_operator'],
		plant(node) {
			const op = operatorToken(node);
			const next = op && { and: 'or', or: 'and', '&&': '||', '||': '&&' }[op.type];
			if (!op || !next || !inCondition(node)) return null;
			return {
				edits: [swap(op, next)],
				title: `\`${op.type}\` became \`${next}\` in a condition`,
				why: `The branch now runs for the wrong inputs: whenever only one side of \`${node.text}\` is true.`
			};
		}
	},
	{
		id: 'boundary-shifted',
		on: ['binary_operator'],
		plant(node) {
			const op = operatorToken(node);
			const next = op && flipBoundary(op.type);
			if (!op || !next || HOUSEKEEPING.test(node.text) || sameWhenEqual(node)) return null;
			// Two measured numbers are hardly ever equal, so the boundary itself never comes up.
			if (/\d\.\d|\b(delta|randf\w*|length|distance_\w+|dot|abs\w*)\b/.test(node.text)) return null;
			return {
				edits: [swap(op, next)],
				title: `Boundary moved from \`${op.type}\` to \`${next}\``,
				why: `Wrong result exactly when both sides of \`${node.text}\` are equal.`
			};
		}
	},
	{
		id: 'delta-dropped',
		on: ['binary_operator'],
		plant(node) {
			const left = node.childForFieldName('left');
			const right = node.childForFieldName('right');
			if (operatorToken(node)?.type !== '*' || !left || !right) return null;
			const isDelta = (n: Node) => /^_?(delta|dt)$/.test(n.text);
			if (isDelta(left) === isDelta(right)) return null;
			return {
				edits: [swap(node, isDelta(left) ? right.text : left.text)],
				title: '`delta` forgotten',
				why: `\`${node.text}\` no longer depends on the time that passed, so the speed changes with the frame rate.`
			};
		}
	},
	{
		id: 'shared-state-mutated',
		on: ['attribute_call'],
		plant(node, source) {
			if (callee(node) !== 'duplicate' || !/^(true|false)?$/.test(args(node)[0]?.text ?? ''))
				return null;
			const edit = unchain(node);
			if (!edit) return null;
			// A local copy that nobody changes is as good as the original.
			const local = node.parent?.parent;
			if (local?.type === 'variable_statement') {
				const name = local.childForFieldName('name')?.text ?? '';
				const rest = source.slice(node.endIndex, functionOf(node)?.endIndex);
				const change = `\\.(append\\w*|push_\\w+|pop_\\w+|insert|erase|remove_at|clear|sort\\w*|reverse|shuffle|merge|resize|set|fill)\\(`;
				if (!new RegExp(`\\b${name}([.[][\\w."'\\]]*\\s*[-+*/]?=(?!=)|${change})`).test(rest))
					return null;
			}
			return {
				edits: [edit],
				title: 'Works on the original, not a copy',
				why: 'Everyone who holds it shares the same data, so one change shows up everywhere.'
			};
		}
	},
	{
		id: 'signal-not-connected',
		on: ['expression_statement'],
		plant(node, source) {
			const call = lastCall(node);
			const signal = call?.previousNamedSibling?.text;
			if (!call || callee(call) !== 'connect' || !signal) return null;
			return {
				edits: [drop(node, source)],
				title: 'Signal not connected',
				why: `When \`${signal}\` is emitted, nothing happens.`
			};
		}
	},
	{
		id: 'signal-not-emitted',
		on: ['expression_statement'],
		plant(node, source) {
			const call = lastCall(node);
			if (!call || !/^emit(_signal)?$/.test(callee(call))) return null;
			const signal =
				callee(call) === 'emit' ? call.previousNamedSibling?.text : args(call)[0]?.text;
			if (!signal) return null;
			return {
				edits: [drop(node, source)],
				title: 'Signal never sent',
				why: `Everything that waits for \`${signal.replace(/^&?"|"$/g, '')}\` is not told.`
			};
		}
	},
	{
		id: 'await-dropped',
		on: ['await_expression'],
		plant(node, source) {
			const inner = named(node)[0];
			if (node.parent?.type !== 'expression_statement' || !inner) return null;
			const last = inner.type === 'attribute' ? named(inner).at(-1)! : inner;
			const isCall = /^(attribute_call|call)$/.test(last.type);
			return {
				// A signal on its own does nothing, so waiting for it goes away as a whole.
				edits: [isCall ? swap(node, inner.text) : drop(node.parent, source)],
				title: 'Missing `await`',
				why: `The code goes on before \`${inner.text}\` is done.`
			};
		}
	},
	{
		id: 'node-not-freed',
		on: ['expression_statement'],
		plant(node, source) {
			const call = lastCall(node);
			if (!call || !/^(queue_free|free)$/.test(callee(call))) return null;
			return {
				edits: [drop(node, source)],
				title: 'Node never removed',
				why: `Without \`${named(node)[0]!.text}\` it stays in the game and keeps running.`
			};
		}
	},
	{
		id: 'limit-removed',
		on: ['call'],
		plant(node) {
			const [value, low, high, more] = args(node);
			if (!/^clamp[fi]?$/.test(callee(node)) || !value || !low || !high || more) return null;
			return {
				edits: [swap(node, value.text)],
				title: 'Limit removed',
				why: `\`${value.text}\` can now leave the range from ${low.text} to ${high.text}.`
			};
		}
	},
	{
		id: 'wrong-angle-unit',
		on: ['call'],
		plant(node) {
			const [angle, more] = args(node);
			if (!/^(deg_to_rad|rad_to_deg)$/.test(callee(node)) || !angle || more) return null;
			return {
				edits: [swap(node, angle.text)],
				title: 'Degrees and radians mixed up',
				why: `\`${node.text}\` is now off by a factor of 57.`
			};
		}
	},
	{
		id: 'not-normalized',
		on: ['attribute_call'],
		plant(node) {
			const edit = callee(node) === 'normalized' ? unchain(node) : null;
			if (!edit) return null;
			return {
				edits: [edit],
				title: '`normalized()` dropped',
				why: 'It was meant as a direction only. Now its length counts as well, the way diagonal movement gets faster.'
			};
		}
	},
	{
		id: 'local-position',
		on: ['identifier'],
		plant(node) {
			const next = { global_position: 'position', global_rotation: 'rotation' }[node.text];
			if (!next || node.nextNamedSibling?.type === 'inferred_type') return null;
			// Only where it is read: as a target of an assignment it is noticed at once.
			for (let n: Node = node; n.parent && n.parent.type !== 'body'; n = n.parent)
				if (/assignment$/.test(n.parent.type) && n.parent.childForFieldName('left')?.id === n.id)
					return null;
			return {
				edits: [swap(node, next)],
				title: `\`${node.text}\` became \`${next}\``,
				why: 'Right only while the parent stands at the origin, wrong as soon as it has moved.'
			};
		}
	},
	{
		id: 'whole-number-division',
		on: ['binary_operator'],
		plant(node) {
			if (operatorToken(node)?.type !== '/') return null;
			const sides = [node.childForFieldName('left'), node.childForFieldName('right')];
			const casts = sides.filter(s => s?.type === 'call' && callee(s) === 'float');
			const other = sides.find(s => !casts.includes(s));
			if (casts.length !== 1 || !casts[0] || /\./.test(other?.text ?? '')) return null;
			const inner = args(casts[0])[0];
			if (!inner || /\bget\(|\[|\d\.\d/.test(inner.text)) return null;
			return {
				edits: [swap(casts[0], /^[\w.()[\]]+$/.test(inner.text) ? inner.text : `(${inner.text})`)],
				title: 'Division of whole numbers',
				why: `\`${node.text}\` now loses everything after the point, so 1 / 2 is 0.`
			};
		}
	},
	{
		id: 'wrong-time-unit',
		on: ['binary_operator'],
		plant(node) {
			const op = operatorToken(node)?.type;
			const left = node.childForFieldName('left');
			const right = node.childForFieldName('right')?.text ?? '';
			if (!left || !/^(1_?000(\.0?)?|0?\.001|60(\.0?)?|3600(\.0?)?)$/.test(right)) return null;
			if (op !== '*' && op !== '/') return null;
			if (!/sec|min|hour|time|ticks|ms\b|day/i.test(node.parent?.text ?? '')) return null;
			return {
				edits: [swap(node, left.text)],
				title: 'Time unit conversion dropped',
				why: `\`${node.text}\` is now off by a factor of ${right === '.001' || right === '0.001' ? 1000 : right}.`
			};
		}
	},
	{
		id: 'arguments-swapped',
		on: ['call', 'attribute_call'],
		plant(node) {
			const list = args(node);
			const name = callee(node);
			if (
				/^(max[fi]?|min[fi]?|is_equal_approx|print\w*|str|distance_(squared_)?to|assert\w*|has_\w+|connect|emit\w*)$/.test(
					name
				)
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
		id: 'off-by-one',
		on: ['binary_operator'],
		plant(node) {
			const op = operatorToken(node)?.type;
			const left = node.childForFieldName('left');
			if (!left || node.childForFieldName('right')?.text !== '1' || (op !== '+' && op !== '-'))
				return null;
			const call = node.parent?.parent;
			if (call?.type !== 'call' || callee(call) !== 'range') return null;
			return {
				edits: [swap(node, left.text)],
				title: 'Off by one',
				why: `\`${node.text}\` lost its \`${op} 1\`, so the loop ends in the wrong place.`
			};
		}
	},
	{
		id: 'default-dropped',
		on: ['attribute_call'],
		plant(node) {
			const [key, fallback, extra] = args(node);
			if (callee(node) !== 'get' || !key || !fallback || extra || fallback.type === 'null')
				return null;
			// Nothing and an empty text are both different from "forward".
			const outer = node.parent?.parent;
			if (
				/^(&?""|0|false|\[\]|\{\})$/.test(fallback.text) &&
				outer?.type === 'binary_operator' &&
				/^[!=]=$/.test(operatorToken(outer)?.type ?? '')
			)
				return null;
			return {
				edits: [{ start: key.endIndex, end: fallback.endIndex, text: '' }],
				title: 'Default value dropped',
				why: `When ${key.text} is absent the result is null instead of \`${fallback.text}\`.`
			};
		}
	},
	{
		id: 'some-every-mixed-up',
		on: ['attribute_call'],
		plant(node) {
			const name = node.child(0);
			const next = name && { any: 'all', all: 'any' }[name.text];
			if (!name || !next || args(node).length !== 1) return null;
			return {
				edits: [swap(name, next)],
				title: `\`${name.text}\` became \`${next}\``,
				why: 'Wrong for lists where only part of the items match, and for empty lists.'
			};
		}
	}
];

export const gdscriptOperators: Operator[] = catalog.map(operator => ({
	...operator,
	plant: (node, source) =>
		inFunction(node) && functionOf(node) && !isTalk(node) ? operator.plant(node, source) : null
}));
