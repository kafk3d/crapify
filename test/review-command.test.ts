import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { grade, type Ruling } from '../src/judge.ts';
import { makeBug } from '../src/plant.ts';
import { toCard, toTerminal } from '../src/report.ts';
import { shop } from './fixtures.ts';
import { crapify, fakeBin, fingerprint, linkModules, makeRepo, temp, write } from './helpers.ts';

const before = 'if (total >= 100) return 10;\n';
const bug = makeBug(
	'catalog',
	{
		operator: 'x',
		title: 'Boundary',
		why: 'w',
		file: 'src/discount.ts',
		line: 1,
		symbol: 'discount'
	},
	[{ file: 'src/discount.ts', before, after: before.replace('>=', '>') }]
);
const judge = (data: Ruling) => async () => ({ data, costUsd: 0.01 });

describe('judge', () => {
	const review =
		'In `src/discount.ts` the check is now **strict**, so an order of exactly 100 loses its discount.';

	it('accepts a catch backed by a real quote, whatever the formatting', async () => {
		const quote = 'the check is now strict, so an order of exactly 100 loses its discount.';
		const g = await grade(
			judge({ findings: ['a'], reported: [{ bug: 1, quote }] }),
			review,
			[bug],
			false
		);
		expect([...g.caught.keys()]).toEqual([bug.id]);
	});

	it('rejects an invented quote and an unknown bug', async () => {
		const reported = [
			{ bug: 1, quote: 'totals of exactly one hundred are wrong' },
			{ bug: 7, quote: 'the check is now strict' }
		];
		const g = await grade(judge({ findings: [], reported }), review, [bug], false);
		expect(g.caught.size).toBe(0);
	});

	it('does not ask anyone when the review never names the place', async () => {
		const ask = async () => {
			throw new Error('should not be called');
		};
		expect((await grade(ask, 'Looks good to me.', [bug], false)).caught.size).toBe(0);
	});

	it('reports its own failure instead of counting a miss', async () => {
		const g = await grade(async () => ({ costUsd: null, error: 'down' }), review, [bug], false);
		expect(g.error).toBe('down');
	});
});

/**
 * Stand-in for claude. As a reviewer it spots a strict comparison in the diff and always nags about
 * docs. As a judge it copies the matching line of the review.
 */
const claude = `
const { execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('9.9 (fake)'); process.exit(); }
const input = require('node:fs').readFileSync(0, 'utf8');
if (args.includes('--json-schema')) {
  const review = input.split('<review>')[1];
  const bugs = [...input.matchAll(/^Bug (\\d+): (\\S+):\\d+ Boundary/gm)];
  const reported = bugs.flatMap(([, n, file]) => {
    const line = review.split('\\n').find(l => l.includes(file) && l.includes('boundary'));
    return line ? [{ bug: Number(n), quote: line }] : [];
  });
  const findings = review.split('\\n').filter(l => l.startsWith('- '));
  console.log(JSON.stringify({ result: '', structured_output: { findings, reported }, total_cost_usd: 0.01 }));
  process.exit();
}
const diff = execFileSync('git', ['diff', 'main...HEAD'], { encoding: 'utf8' });
const out = ['- please add docs'];
let file = '';
for (const l of diff.split('\\n')) {
  if (l.startsWith('+++ b/')) file = l.slice(6);
  if (/^\\+.*(total > 100|count >= 0)/.test(l)) out.push('- ' + file + ': the boundary is off by one here');
}
console.log(JSON.stringify({ result: out.join('\\n'), total_cost_usd: 0.1 }));
`;
/** Stand-in for codex: silent, and keeps a record of what it could see. */
const codex = (log: string) => `
const { execSync } = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('codex 1'); process.exit(); }
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({
  cwd: process.cwd(), files: execSync('ls -A && git ls-files').toString(),
  log: execSync('git log --all --format=%s%n%an').toString(), env: Object.keys(process.env)
}) + '\\n');
fs.writeFileSync(args[args.indexOf('-o') + 1], 'No problems found.');
`;

describe.concurrent('crapifyme review', () => {
	it('scores reviewers on planted bugs and on clean code, and hides the setup from them', async () => {
		const { 'src/discount.ts': discount, 'src/stock.ts': stock, ...base } = shop;
		const dir = makeRepo(['init', base]);
		linkModules(dir);
		write(dir, { 'src/discount.ts': discount, 'src/stock.ts': stock });
		writeFileSync(join(dir, '.env'), 'KEY=1');
		const start = fingerprint(dir);
		const log = join(temp(), 'seen.jsonl');
		const bin = fakeBin({ claude, codex: codex(log) });
		const card = join(temp(), 'card.svg');
		const r = await crapify(dir, ['review', '--json', '--yes', '--card', card], { bin });
		expect(r.err).toBe('');
		const report = JSON.parse(r.out);
		expect(report.reviewers).toMatchObject([
			{
				name: 'claude',
				version: '9.9 (fake)',
				caught: 2,
				planted: 2,
				cleanFindings: 1,
				cleanReviews: 1
			},
			{ name: 'codex', caught: 0, planted: 2, cleanFindings: 0, cleanReviews: 1, costUsd: null }
		]);
		expect(report.summary).toMatchObject({ planted: 2, caught: 2 });
		expect(fingerprint(dir)).toEqual(start);

		const seen = readFileSync(log, 'utf8');
		expect(seen).not.toMatch(/await crapify(?!-test)/i);
		expect(seen).not.toContain('.env\\n');
		expect(JSON.parse(seen.split('\n')[0]!).log).toBe(
			'Update discount.ts, stock.ts\ndev\nInitial import\ndev\n'
		);
		expect(readFileSync(card, 'utf8')).toMatch(/^<svg[\s\S]*claude[\s\S]*2\/2/);
	});

	it('does not count a remark the reviewer also makes about the clean code', async () => {
		const { 'src/discount.ts': discount, ...base } = shop;
		const dir = makeRepo(['init', base]);
		write(dir, { 'src/discount.ts': discount });
		const nag = `console.log('- src/discount.ts: the boundary is off by one here')`;
		const bin = fakeBin({ claude, nag });
		const r = await crapify(dir, ['review', '--json', '--yes', '--reviewer-cmd', 'nag'], { bin });
		const report = JSON.parse(r.out);
		expect(report.reviewers[0]).toMatchObject({ name: 'nag', caught: 0, planted: 1 });
		expect(report.bugs[0].results[0].evidence).toContain('the same about the code without the bug');
	});

	it('uses recent commits when there is no current change', async () => {
		const filler = Array.from({ length: 15 }, (_, i) => `export const n${i} = ${i};\n`).join('');
		const dir = makeRepo(
			['init', { 'a.ts': '' }],
			['Add limits', { 'b.ts': `${filler}export const f = (a: number) => a < 5;\n` }]
		);
		const r = await crapify(dir, ['review', '--json', '--yes'], {
			bin: fakeBin({ claude, codex: codex('/dev/null') })
		});
		expect(JSON.parse(r.out).cover).toEqual(['Add limits']);
	});

	it('spends nothing without consent', async () => {
		const dir = makeRepo(['init', shop]);
		write(dir, { 'src/extra.ts': 'export const f = (a: number) => a < 5;\n' });
		const log = join(temp(), 'seen');
		writeFileSync(log, '');
		const r = await crapify(dir, ['review'], { bin: fakeBin({ claude, codex: codex(log) }) });
		expect(r.code).toBe(2);
		expect(r.err).toContain('2 reviews by each of claude, codex');
		expect(readFileSync(log, 'utf8')).toBe('');
	});

	it('reports a broken reviewer as not run, never as a miss', async () => {
		const dir = makeRepo(['init', shop]);
		write(dir, { 'src/extra.ts': 'export const f = (a: number) => a < 5;\n' });
		const broken = `console.error('no credits'); process.exit(1)`;
		const bin = fakeBin({ claude, broken });
		const r = await crapify(dir, ['review', '--json', '--yes', '--reviewer-cmd', 'broken'], {
			bin
		});
		const report = JSON.parse(r.out);
		expect(report.reviewers[0]).toMatchObject({ planted: 0, errors: ['no credits'] });
		expect(report.bugs[0].results[0].verdict).toBe('not-run');
	});

	it('reads the list of events that claude prints in verbose mode', async () => {
		const dir = makeRepo(['init', shop]);
		write(dir, { 'src/extra.ts': 'export const f = (a: number) => a < 5;\n' });
		const verbose = claude.replaceAll(
			/console\.log\(JSON\.stringify\((\{ result.*\})\)\);/g,
			"console.log(JSON.stringify([{ type: 'system' }, { type: 'result', modelUsage: { 'claude-x': {} }, ...$1 }]));"
		);
		expect(verbose).not.toBe(claude);
		const bin = fakeBin({ claude: verbose });
		const r = await crapify(dir, ['review', '--json', '--yes', '--with', 'claude'], { bin });
		const report = JSON.parse(r.out);
		expect(report.reviewers[0]).toMatchObject({
			models: ['claude-x'],
			cleanFindings: 1,
			errors: []
		});
		expect(report.bugs[0].results[0]).toMatchObject({ review: '- please add docs' });
	});

	it('does not take an empty answer for a miss', async () => {
		const dir = makeRepo(['init', shop]);
		write(dir, { 'src/extra.ts': 'export const f = (a: number) => a < 5;\n' });
		const silent = `console.log(process.argv.includes('--version') ? '9.9' : '[{"type":"system"}]')`;
		const bin = fakeBin({ claude: silent });
		const r = await crapify(dir, ['review', '--json', '--yes', '--with', 'claude'], { bin });
		const report = JSON.parse(r.out);
		expect(report.bugs[0].results[0].verdict).toBe('not-run');
		expect(report.reviewers[0].errors).toEqual(['claude gave no answer']);
	});
});

describe.concurrent('crapifyme review --devious', () => {
	it('keeps only bugs that are proven by a test and slip past the existing ones', async () => {
		const dir = makeRepo(['init', shop]);
		linkModules(dir);
		const source = `export function seats(a: number, b: number): number {\n\treturn a + b;\n}\n`;
		write(dir, { 'src/seats.ts': source });
		const proof = (expected: number) =>
			`import { expect, it } from 'vitest';\nimport { seats } from '../src/seats.ts';\nit('adds', () => expect(seats(2, 1)).toBe(${expected}));\n`;
		const idea = (title: string, replace: string, test_code: string) => ({
			title,
			why: 'w',
			file: 'src/seats.ts',
			find: 'a + b',
			replace,
			test_file: `test/${title}.test.ts`,
			test_code
		});
		const ideas = [
			idea('equivalent', 'b + a', proof(3)),
			idea('wrong-proof', 'a - b', proof(4)),
			idea('real', 'a - b', proof(3)),
			{ ...idea('elsewhere', 'x', proof(3)), file: 'src/stock.ts' },
			{ ...idea('escape', 'a * b', proof(3)), test_file: '../evil.test.ts' }
		];
		const author = claude.replace(
			"if (args.includes('--json-schema')) {",
			`if (input.includes('<change>')) { console.log(JSON.stringify({ structured_output: { bugs: ${JSON.stringify(ideas)} } })); process.exit(); }\nif (args.includes('--json-schema')) {`
		);
		const r = await crapify(
			dir,
			['review', '--devious', '--with', 'claude', '--json', '--yes', '--bugs', '5'],
			{
				bin: fakeBin({ claude: author })
			}
		);
		expect(r.err).toBe('');
		const report = JSON.parse(r.out);
		expect(report.bugs.map((b: any) => b.bug.title)).toEqual(['real']);
		expect(report.notes.join()).toContain('4 written bugs were thrown out');
	});

	it('uses a change with code in it, and keeps a proven bug next to the changed lines', async () => {
		const seats = `export function seats(a: number, b: number): number {\n\treturn a + b;\n}\n`;
		const more = Array.from(
			{ length: 6 },
			(_, i) => `export function row${i}(n: number) {\n\treturn n + ${i};\n}\n`
		);
		const notes = Array.from({ length: 30 }, (_, i) => `// Note ${i}\n`);
		const dir = makeRepo(
			['init', { ...shop, 'src/seats.ts': seats }],
			['Count rows', { 'src/seats.ts': seats + more.join('') }],
			['Explain', { 'src/stock.ts': notes.join('') + shop['src/stock.ts'] }]
		);
		linkModules(dir);
		const ideas = [
			{
				title: 'real',
				why: 'w',
				file: 'src/seats.ts',
				find: 'a + b',
				replace: 'a - b',
				test_file: 'test/seats.test.ts',
				test_code: `import { expect, it } from 'vitest';\nimport { seats } from '../src/seats.ts';\nit('adds', () => expect(seats(2, 1)).toBe(3));\n`
			}
		];
		const author = claude.replace(
			"if (args.includes('--json-schema')) {",
			`if (input.includes('<change>')) { console.log(JSON.stringify({ structured_output: { bugs: ${JSON.stringify(ideas)} } })); process.exit(); }\nif (args.includes('--json-schema')) {`
		);
		const r = await crapify(dir, ['review', '--devious', '--with', 'claude', '--json', '--yes'], {
			bin: fakeBin({ claude: author })
		});
		expect(r.err).toBe('');
		const report = JSON.parse(r.out);
		expect(report.cover).toEqual(['Count rows']);
		expect(report.bugs).toHaveLength(1);
		expect(report.reviewers[0]).toMatchObject({ planted: 1, errors: [] });
	});
});

it('the card never shows code or paths', () => {
	const svg = toCard({
		schema: 1,
		command: 'tests',
		version: '2',
		createdAt: '',
		repo: 'secret-repo',
		seed: 1,
		cover: ['secret title'],
		bugs: [{ bug, results: [{ guard: 'tests', verdict: 'missed' }] }],
		reviewers: [],
		notes: []
	});
	expect(svg).toContain('Your tests missed 1 of 1 bug');
	expect(svg).not.toMatch(/secret|discount|Boundary/);
});

it('names a perfect score for what it is', () => {
	const reviewer = (caught: number, planted: number) => ({
		name: 'claude',
		version: '1',
		models: ['m'],
		caught,
		planted,
		cleanFindings: 5,
		cleanReviews: 1,
		costUsd: 1,
		errors: []
	});
	const text = (caught: number, planted = 2) =>
		toTerminal({
			schema: 1,
			command: 'review',
			version: '2',
			createdAt: '',
			repo: 'r',
			seed: 1,
			cover: ['c'],
			bugs: [{ bug, results: [{ guard: 'claude', verdict: 'caught' }] }],
			reviewers: [reviewer(caught, planted)],
			notes: []
		});
	expect(text(2)).toContain('claude caught all 2 bugs');
	expect(text(1)).toContain('claude missed 1 of 2 bugs');
	expect(text(1, 1)).toContain('claude caught the only bug');
});
