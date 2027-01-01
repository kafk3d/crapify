import { createHash } from 'node:crypto';
import { createTwoFilesPatch } from './diff.ts';
import { gdscriptOperators } from './operators/gdscript.ts';
import { jsOperators } from './operators/js.ts';
import { pythonOperators } from './operators/python.ts';
import type { Edit } from './operators/types.ts';
import { enclosingSymbol, langOf, parse, reparse, walk } from './parse.ts';
import type { Bug, Patch, Source } from './types.ts';

export function applyEdits(source: string, edits: Edit[]): string {
	return [...edits]
		.sort((a, b) => b.start - a.start)
		.reduce((text, e) => text.slice(0, e.start) + e.text + text.slice(e.end), source);
}

/** Smallest run of whole lines around a change that occurs only once in the file. */
export function toPatch(file: string, before: string, after: string): Patch {
	const a = before.split('\n');
	const b = after.split('\n');
	let top = 0;
	while (top < a.length && top < b.length && a[top] === b[top]) top++;
	let bottom = 0;
	while (
		bottom < a.length - top &&
		bottom < b.length - top &&
		a[a.length - 1 - bottom] === b[b.length - 1 - bottom]
	)
		bottom++;
	for (let pad = 0; ; pad++) {
		const from = Math.max(0, top - pad);
		const keep = Math.max(0, bottom - pad);
		const find = a.slice(from, a.length - keep).join('\n');
		const lines = b.slice(from, b.length - keep);
		// With no lines left on one side, a neighbour is needed or a blank line would remain.
		const usable = find !== '' && lines.length > 0 && count(before, find) === 1;
		if (usable || (from === 0 && keep === 0)) return { file, find, replace: lines.join('\n') };
	}
}

export function count(text: string, part: string): number {
	let n = 0;
	for (let i = text.indexOf(part); i !== -1; i = text.indexOf(part, i + 1)) n++;
	return n;
}

/** Applies a patch, or returns null when the code it targets has changed. */
export function applyPatch(source: string, patch: Patch): string | null {
	if (count(source, patch.find) !== 1) return null;
	const at = source.indexOf(patch.find);
	return source.slice(0, at) + patch.replace + source.slice(at + patch.find.length);
}

export const shortHash = (...parts: string[]): string =>
	createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 6);

export function makeBug(
	source: Source,
	info: Pick<Bug, 'operator' | 'title' | 'why' | 'file' | 'line' | 'symbol'>,
	changes: { file: string; before: string; after: string }[]
): Bug {
	const patches = changes.map(c => toPatch(c.file, c.before, c.after));
	return {
		id: shortHash(info.operator, ...patches.flatMap(p => [p.file, p.find, p.replace])),
		source,
		...info,
		patches,
		diff: changes.map(c => createTwoFilesPatch(c.file, c.before, c.after)).join('\n')
	};
}

/** Keeps quoted code on one line and at a length that reads well in a terminal. */
const shorten = (text: string): string =>
	text.replace(/`[^`]+`/g, code => {
		const flat = code.replace(/\s+/g, ' ');
		return flat.length > 72 ? `${flat.slice(0, 68)}…\`` : flat;
	});

/** Every catalog bug that fits this file, optionally only on the given lines. */
export async function candidates(
	file: string,
	source: string,
	lines?: Set<number>
): Promise<Bug[]> {
	const lang = langOf(file);
	if (!lang) return [];
	const tree = await parse(source, lang);
	if (tree.rootNode.hasError) return [];
	const operators =
		lang === 'python' ? pythonOperators : lang === 'gdscript' ? gdscriptOperators : jsOperators;
	const found: Bug[] = [];
	for (const node of walk(tree.rootNode)) {
		for (const operator of operators) {
			if (!operator.on.includes(node.type)) continue;
			const planting = operator.plant(node, source);
			if (!planting) continue;
			const first = Math.min(...planting.edits.map(e => e.start));
			const offset = source.slice(first).search(/\S/);
			const line = source.slice(0, first + Math.max(0, offset)).split('\n').length;
			if (lines && !lines.has(line)) continue;
			const after = applyEdits(source, planting.edits);
			if (after === source) continue;
			const broken = await reparse(tree, source, planting.edits, lang);
			const valid = !broken.rootNode.hasError;
			broken.delete();
			if (!valid) continue;
			found.push(
				makeBug(
					'catalog',
					{
						operator: operator.id,
						title: planting.title,
						why: shorten(planting.why),
						file,
						line,
						symbol: enclosingSymbol(node)
					},
					[{ file, before: source, after }]
				)
			);
		}
	}
	tree.delete();
	return found;
}

export function rng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Picks a varied set: new kinds of bug first, then new functions. */
export function pick(bugs: Bug[], n: number, seed: number): Bug[] {
	const random = rng(seed);
	const pool = bugs
		.map(bug => ({ bug, key: random() }))
		.sort((a, b) => a.key - b.key)
		.map(x => x.bug);
	const chosen: Bug[] = [];
	const kinds = new Map<string, number>();
	const places = new Map<string, number>();
	const place = (b: Bug) => `${b.file}#${b.symbol}`;
	while (chosen.length < n && pool.length) {
		const score = (b: Bug) => (kinds.get(b.operator) ?? 0) * 2 + (places.get(place(b)) ?? 0);
		let best = 0;
		for (let i = 1; i < pool.length; i++) if (score(pool[i]!) < score(pool[best]!)) best = i;
		const [bug] = pool.splice(best, 1);
		chosen.push(bug!);
		kinds.set(bug!.operator, (kinds.get(bug!.operator) ?? 0) + 1);
		places.set(place(bug!), (places.get(place(bug!)) ?? 0) + 1);
	}
	return chosen;
}
