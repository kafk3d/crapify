/** A small unified diff. Planted bugs change a few lines, so it favours clarity over speed. */
export function createTwoFilesPatch(
	file: string,
	before: string,
	after: string,
	context = 3
): string {
	const a = before.replace(/\n$/, '').split('\n');
	const b = after.replace(/\n$/, '').split('\n');
	const hunks: Region[][] = [];
	for (const r of regions(a, b)) {
		const previous = hunks.at(-1);
		if (previous && r.a0 - previous.at(-1)!.a1 <= context * 2) previous.push(r);
		else hunks.push([r]);
	}
	const out = [`--- a/${file}`, `+++ b/${file}`];
	for (const hunk of hunks) {
		const first = hunk[0]!.a0 - context;
		const from = first > 0 ? first : 0;
		const to = Math.min(a.length, hunk.at(-1)!.a1 + context);
		const grown = hunk.reduce((n, r) => n + (r.b1 - r.b0) - (r.a1 - r.a0), 0);
		const start = from + hunk[0]!.b0 - hunk[0]!.a0;
		out.push(`@@ -${from + 1},${to - from} +${start + 1},${to - from + grown} @@`);
		let at = from;
		for (const r of hunk) {
			for (const l of a.slice(at, r.a0)) out.push(` ${l}`);
			for (const l of a.slice(r.a0, r.a1)) out.push(`-${l}`);
			for (const l of b.slice(r.b0, r.b1)) out.push(`+${l}`);
			at = r.a1;
		}
		for (const l of a.slice(at, to)) out.push(` ${l}`);
	}
	return out.join('\n');
}

interface Region {
	a0: number;
	a1: number;
	b0: number;
	b1: number;
}

/** Changed regions. Resynchronises on the nearest pair of equal lines after a difference. */
function regions(a: string[], b: string[]): Region[] {
	const found: Region[] = [];
	let i = 0;
	let j = 0;
	while (i < a.length || j < b.length) {
		if (i < a.length && j < b.length && a[i] === b[j]) {
			i++;
			j++;
			continue;
		}
		const [di, dj] = resync(a, b, i, j);
		found.push({ a0: i, a1: i + di, b0: j, b1: j + dj });
		i += di;
		j += dj;
	}
	return found;
}

function resync(a: string[], b: string[], i: number, j: number): [number, number] {
	const same = (x: number, y: number) =>
		(x >= a.length && y >= b.length) ||
		(x < a.length &&
			y < b.length &&
			a[x] === b[y] &&
			(a[x + 1] === b[y + 1] || a[x]!.trim() !== ''));
	for (let d = 1; d <= a.length - i + (b.length - j); d++)
		for (let x = 0; x <= d; x++) {
			const y = d - x;
			if (i + x <= a.length && j + y <= b.length && same(i + x, j + y)) return [x, y];
		}
	return [a.length - i, b.length - j];
}
