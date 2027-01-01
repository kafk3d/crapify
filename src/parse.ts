import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Edit, Language, Parser, type Node, type Point, type Tree } from 'web-tree-sitter';
import type { Lang } from './types.ts';

const here = dirname(fileURLToPath(import.meta.url));
const grammarDir = [join(here, '../grammars'), join(here, '../../grammars')].find(existsSync);

let ready: Promise<void> | undefined;
const parsers = new Map<Lang, Promise<Parser>>();

export function langOf(file: string): Lang | null {
	if (/\.d\.[cm]?ts$/.test(file)) return null;
	if (/\.[cm]?ts$/.test(file)) return 'typescript';
	if (/\.tsx$/.test(file)) return 'tsx';
	if (/\.([cm]?js|jsx)$/.test(file)) return 'javascript';
	if (/\.py$/.test(file)) return 'python';
	if (/\.gd$/.test(file)) return 'gdscript';
	return null;
}

async function load(lang: Lang): Promise<Parser> {
	ready ??= Parser.init();
	await ready;
	if (!grammarDir) throw new Error('crapify grammars are missing from this install');
	const language = await Language.load(join(grammarDir, `tree-sitter-${lang}.wasm`));
	const parser = new Parser();
	parser.setLanguage(language);
	return parser;
}

export async function parse(source: string, lang: Lang, old?: Tree): Promise<Tree> {
	let parser = parsers.get(lang);
	if (!parser) {
		parser = load(lang);
		parsers.set(lang, parser);
	}
	const tree = (await parser).parse(source, old);
	if (!tree) throw new Error(`could not parse ${lang} source`);
	return tree;
}

const pointAt = (text: string, index: number): Point => {
	const before = text.slice(0, index);
	const line = before.lastIndexOf('\n') + 1;
	return { row: before.split('\n').length - 1, column: index - line };
};

/** Parses a file again after small changes, reading only what they touch. That is many times faster. */
export async function reparse(
	tree: Tree,
	source: string,
	edits: { start: number; end: number; text: string }[],
	lang: Lang
): Promise<Tree> {
	const old = tree.copy();
	let text = source;
	// From the end, so that the places of the others stay right.
	for (const { start, end, text: put } of [...edits].sort((a, b) => b.start - a.start)) {
		const next = text.slice(0, start) + put + text.slice(end);
		old.edit(
			new Edit({
				startIndex: start,
				oldEndIndex: end,
				newEndIndex: start + put.length,
				startPosition: pointAt(text, start),
				oldEndPosition: pointAt(text, end),
				newEndPosition: pointAt(next, start + put.length)
			})
		);
		text = next;
	}
	try {
		return await parse(text, lang, old);
	} finally {
		old.delete();
	}
}

export function* walk(node: Node): Generator<Node> {
	yield node;
	for (const child of node.namedChildren) if (child) yield* walk(child);
}

const NAMED_SCOPES = new Set([
	'function_declaration',
	'generator_function_declaration',
	'method_definition',
	'class_declaration',
	'function_definition',
	'constructor_definition',
	'class_definition',
	'variable_declarator'
]);

/** Name of the innermost function, method or class around a node. */
export function enclosingSymbol(node: Node): string {
	for (let n: Node | null = node.parent; n; n = n.parent) {
		if (!NAMED_SCOPES.has(n.type)) continue;
		if (n.type === 'variable_declarator') {
			const value = n.childForFieldName('value')?.type;
			if (value !== 'arrow_function' && value !== 'function_expression') continue;
		}
		const name = n.childForFieldName('name')?.text;
		if (name) return name;
		if (n.type === 'constructor_definition') return '_init';
	}
	return '';
}
