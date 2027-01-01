import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { Node } from 'web-tree-sitter';
import { langOf, parse } from './parse.ts';
import { place, projectOf } from './godot.ts';
import { tempDir } from './proc.ts';
import type { Testbed } from './testbed.ts';
import type { Bug, Lang } from './types.ts';

/** Start of the statement that holds a line, when it sits in a block. Code put there runs first. */
function statementAt(root: Node, source: string, line: number): number | null {
	const row = line - 1;
	const column = Math.max(0, (source.split('\n')[row] ?? '').search(/\S/));
	let node: Node | null = root.descendantForPosition({ row, column });
	const isBlock = (n: Node | null) => /^(statement_block|block|body)$/.test(n?.type ?? '');
	while (node && !isBlock(node.parent)) node = node.parent;
	// `@warning_ignore` in GDScript belongs to the statement after it.
	while (node?.previousNamedSibling?.type === 'annotation') node = node.previousNamedSibling;
	return node?.startIndex ?? null;
}

/** Puts code in front of statements. Returns null when the result would not be valid. */
export async function insertBefore(
	source: string,
	lang: Lang,
	code: { line: number; text: string }[]
): Promise<string | null> {
	const tree = await parse(source, lang);
	const places = code.flatMap(({ line, text }) => {
		const at = statementAt(tree.rootNode, source, line);
		if (at === null) return [];
		if (lang !== 'python' && lang !== 'gdscript') return [{ at, text: `${text} ` }];
		// `x; if y:` is not valid Python, so a compound statement gets its own line.
		const indent = source.slice(source.lastIndexOf('\n', at - 1) + 1, at);
		return indent.trim() ? [] : [{ at, text: `${text}\n${indent}` }];
	});
	tree.delete();
	if (!places.length) return null;
	const out = places
		.sort((a, b) => b.at - a.at)
		.reduce((s, p) => s.slice(0, p.at) + p.text + s.slice(p.at), source);
	const changed = await parse(out, lang);
	const broken = changed.rootNode.hasError;
	changed.delete();
	return broken ? null : out;
}

/**
 * Notes which test is running. Vitest and Jest keep that in globals, pytest in the environment.
 * The code is a string, so that type checks inside a test run have nothing to complain about.
 */
function mark(lang: Lang, n: number, log: string): string {
	if (lang === 'python') {
		const define = [
			'import os, sys',
			'def note(n, seen=set(), get=os.environ.get, open=os.open, write=os.write, close=os.close):',
			'    try:',
			'        key = (n, get("PYTEST_CURRENT_TEST", ""))',
			'        if key not in seen:',
			'            seen.add(key)',
			`            f = open(${JSON.stringify(log)}, os.O_WRONLY | os.O_APPEND | os.O_CREAT)`,
			'            write(f, ("%d\\t%s\\n" % key).encode())',
			'            close(f)',
			'    except Exception:',
			'        pass',
			'sys._crapify = note'
		].join('\n');
		return `hasattr(__import__("sys"), "_crapify") or exec(${JSON.stringify(define)}, {}); __import__("sys")._crapify(${n})`;
	}
	if (lang === 'gdscript')
		// Written so that it also passes where every warning counts as an error.
		return `if not Engine.has_meta(&"crapify_${n}") and load("res://addons/crapify/scout.gd").call(&"note", ${n}): pass`;
	const note =
		'(globalThis.__crapify??=(()=>{const seen=new Set();return n=>{let t="";' +
		'try{t=globalThis.__vitest_worker__?.filepath??globalThis.expect?.getState?.().testPath??""}catch{}' +
		'const key=n+"\\t"+t;if(!seen.has(key)){seen.add(key);' +
		`process.getBuiltinModule("node:fs").appendFileSync(${JSON.stringify(log)},key+"\\n")}}})())`;
	// `void` keeps code without semicolons from reading this as a call of the line before.
	return `void (0,eval)(${JSON.stringify(`try{${note}(${n})}catch{}`)});`;
}

/** Marks the places that are about to be broken, to learn from a clean run which tests get there. */
export class Scout {
	/** Marked versions of the files to break. */
	readonly files = new Map<string, string>();
	/** Bugs whose place carries a mark. */
	readonly marked = new Set<string>();
	private readonly log = join(tempDir('marks-'), 'log');
	private readonly bugs: Bug[];
	private taken = 0;

	private constructor(bugs: Bug[]) {
		this.bugs = bugs;
	}

	static async create(bed: Testbed, bugs: Bug[]): Promise<Scout> {
		const scout = new Scout(bugs);
		for (const file of new Set(bugs.map(b => b.file))) {
			const lang = langOf(file)!;
			const marks = bugs.flatMap((b, n) =>
				b.file === file ? [{ line: b.line, text: mark(lang, n, scout.log) }] : []
			);
			const marked = await insertBefore(bed.read(file), lang, marks);
			if (marked === null) continue;
			scout.files.set(file, marked);
			bugs.forEach((b, n) => {
				if (b.file === file && marked.includes(mark(lang, n, scout.log))) scout.marked.add(b.id);
			});
			const project = lang === 'gdscript' ? projectOf(bed.dir, dirname(file)) : null;
			if (project === null) continue;
			writeFileSync(scout.log, '', { flag: 'a' });
			place(bed, project, 'scout.gd', text =>
				text.replace('CRAPIFY_LOG', JSON.stringify(scout.log))
			);
		}
		return scout;
	}

	/**
	 * What was noted since the last call, by bug: names of tests as their runner takes them, or an
	 * empty name for a visit outside of any test, such as an import.
	 */
	take(bed: Testbed, cwd: string): Map<string, Set<string>> {
		const seen = new Map<string, Set<string>>();
		let text = '';
		try {
			text = readFileSync(this.log, 'utf8');
		} catch {
			// Nothing got to any of the marks.
		}
		const fresh = text.slice(this.taken);
		this.taken = text.length;
		const from = realpathSync(join(bed.dir, cwd));
		for (const row of fresh.split('\n')) {
			const tab = row.indexOf('\t');
			const bug = this.bugs[Number(row.slice(0, tab))];
			if (tab < 1 || !bug) continue;
			let test = row.slice(tab + 1);
			if (langOf(bug.file) === 'python') test = test.replace(/ \((setup|call|teardown)\)$/, '');
			else if (test && langOf(bug.file) !== 'gdscript') test = relative(from, realpathSync(test));
			seen.set(bug.id, (seen.get(bug.id) ?? new Set()).add(test));
		}
		return seen;
	}
}
