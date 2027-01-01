import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { bank, shop } from './fixtures.ts';
import {
	crapify,
	fingerprint,
	git,
	linkModules,
	makeRepo,
	startCrapify,
	temp,
	write
} from './helpers.ts';

const verdicts = (out: string) =>
	Object.fromEntries(
		JSON.parse(out).bugs.map((b: any) => [
			`${b.bug.file.split('/').at(-1)}:${b.bug.operator}`,
			[b.results[0].verdict, b.results[0].reached]
		])
	);

/** Green alone, red whenever another copy runs at the same moment. */
const selfish = (lock: string) =>
	`node -e "const fs=require('fs');try{fs.mkdirSync('${lock}')}catch{process.exit(1)};setTimeout(()=>{fs.rmdirSync('${lock}');process.exit(fs.readFileSync('src/a.js','utf8').includes('a < b')?0:1)},400)"`;

describe.concurrent('crapifyme with vitest', () => {
	it('does not mistake a port or lock conflict for a caught bug', async () => {
		const dir = makeRepo([
			'init',
			{ 'src/a.js': 'export const f = (a, b) => a < b;\nexport const g = a => a?.b;\n' }
		]);
		const r = await crapify(dir, [
			'--json',
			'--jobs',
			'2',
			'--test',
			selfish(join(temp(), 'lock'))
		]);
		const report = JSON.parse(r.out);
		expect(report.notes.join()).toContain('one at a time');
		expect(verdicts(r.out)['a.js:boundary-shifted'][0]).not.toBe('not-run');
	});

	it('names exactly the holes that are there and leaves the repo alone', async () => {
		const dir = makeRepo(['init', shop]);
		linkModules(dir);
		writeFileSync(join(dir, '.env'), 'KEY=1');
		const before = fingerprint(dir);
		const cache = temp();
		const r = await crapify(dir, ['--json'], { cache });
		expect(r.err).toBe('');
		expect(r.code).toBe(0);
		expect(verdicts(r.out)).toEqual({
			'discount.ts:boundary-shifted': ['caught', undefined],
			'coupon.ts:normalization-dropped': ['missed', true],
			'stock.ts:boundary-shifted': ['not-exercised', undefined]
		});
		expect(JSON.parse(r.out).summary).toEqual({ planted: 3, caught: 1, missed: 2, score: 33 });
		expect(fingerprint(dir)).toEqual(before);

		// The loop an agent goes through: read the bug, add a test, try the same bug again.
		const { id } = JSON.parse(r.out).bugs.find((b: any) => b.bug.file === 'src/coupon.ts').bug;
		expect((await crapify(dir, ['show', id], { cache })).out).toContain('-\treturn code.trim();');
		write(dir, {
			'test/coupon.test.ts': `import { expect, it } from 'vitest';
import { coupon } from '../src/coupon.ts';
it('trims', () => expect(coupon(' A ')).toBe('A'));
`
		});
		const again = await crapify(
			dir,
			['--bug', id, '--jobs', '1', '--json', '--fail-under', '100'],
			{ cache }
		);
		expect(verdicts(again.out)).toEqual({
			'coupon.ts:normalization-dropped': ['caught', undefined]
		});
		expect(again.code).toBe(0);
	});

	it('plants only in the current change and honours --fail-under and .crapifyignore', async () => {
		const dir = makeRepo(['init', shop]);
		linkModules(dir);
		write(dir, {
			'src/stock.ts': shop['src/stock.ts'] + 'export const low = (n: number) => n < 5;\n'
		});
		const r = await crapify(dir, ['--json', '--jobs', '1', '--fail-under', '50']);
		const bugs = JSON.parse(r.out).bugs;
		expect(bugs.map((b: any) => [b.bug.file, b.bug.line])).toEqual([['src/stock.ts', 4]]);
		expect(r.code).toBe(1);
		write(dir, { '.crapifyignore': `${bugs[0].bug.id} # fine\nsrc/c*.ts\n` });
		const rest = JSON.parse((await crapify(dir, ['--json', '--jobs', '1'])).out).bugs.map(
			(b: any) => b.bug.file
		);
		expect(new Set(rest)).toEqual(new Set(['src/discount.ts', 'src/stock.ts']));
	});

	it('runs extra guards', async () => {
		const dir = makeRepo(['init', shop]);
		linkModules(dir);
		const r = await crapify(dir, [
			'--json',
			'--jobs',
			'1',
			'--guard',
			'grep -q "count > 0" src/stock.ts'
		]);
		const stock = JSON.parse(r.out).bugs.find((b: any) => b.bug.file === 'src/stock.ts');
		expect(stock.results.map((x: any) => x.verdict)).toEqual(['not-exercised', 'caught']);
	});

	it('resolves workspace packages to the copy, not to the original', async () => {
		const dir = makeRepo([
			'init',
			{
				'package.json': JSON.stringify({ workspaces: ['packages/*'], type: 'module' }),
				'.gitignore': 'node_modules\n',
				'packages/lib/package.json': JSON.stringify({
					name: '@x/lib',
					type: 'module',
					exports: './index.js'
				}),
				'packages/lib/index.js': 'export const big = n => n > 10;\n',
				'packages/app/package.json': JSON.stringify({ name: 'app', type: 'module' }),
				'packages/app/app.test.js':
					"import test from 'node:test';import assert from 'node:assert';import { big } from '@x/lib';\ntest('x', () => assert.equal(big(10), false));\n"
			}
		]);
		mkdirSync(join(dir, 'node_modules/@x'), { recursive: true });
		symlinkSync('../../packages/lib', join(dir, 'node_modules/@x/lib'));
		const r = await crapify(dir, ['--json', '--test', 'node --test packages/app/app.test.js']);
		expect(verdicts(r.out)).toEqual({ 'index.js:boundary-shifted': ['caught', undefined] });
	});

	it('brings submodules along as they are on disk, and says when one is not there', async () => {
		const inner = makeRepo(['deep', { 'deep.js': 'export const deep = 1;\n' }]);
		const shared = makeRepo(['lib', { 'limit.js': 'export const limit = 0;\n' }]);
		const add = (dir: string, from: string, to: string) =>
			git(dir, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', from, to);
		add(shared, inner, 'nested');
		git(shared, 'commit', '-q', '-m', 'nested');
		const dir = makeRepo([
			'init',
			{
				'package.json': '{"type":"module","scripts":{"test":"node --test"}}',
				'over.js':
					'import { limit } from "./lib/limit.js";\nimport { deep } from "./lib/nested/deep.js";\nexport function over(n) {\n  return n > limit * deep;\n}\n',
				'over.test.js':
					'import { test } from "node:test";\nimport { ok } from "node:assert";\nimport { over } from "./over.js";\ntest("over", () => ok(over(8) && !over(7)));\n'
			}
		]);
		add(dir, shared, 'lib');
		git(dir, 'commit', '-q', '-m', 'lib');
		git(
			dir,
			'-c',
			'protocol.file.allow=always',
			'submodule',
			'--quiet',
			'update',
			'--init',
			'--recursive'
		);
		// Not committed, and the test needs it.
		write(dir, { 'lib/limit.js': 'export const limit = 7;\n' });
		const before = fingerprint(dir);
		const r = await crapify(dir, ['--json']);
		expect(r.err).toBe('');
		const { bugs, notes } = JSON.parse(r.out);
		expect(bugs.map((b: any) => [b.bug.file, b.results[0].verdict])).toEqual([
			['over.js', 'caught']
		]);
		expect(notes).toEqual([]);
		expect(fingerprint(dir)).toEqual(before);

		const clone = join(temp(), 'clone');
		git(dir, 'clone', '-q', dir, clone);
		const empty = await crapify(clone, ['--json']);
		expect(empty.code).toBe(2);
		expect(empty.err).toContain('empty in the copy: lib. Get it with: git submodule update');
	});

	it('says so when tests are already red, and exits with 2', async () => {
		const dir = makeRepo([
			'init',
			{ ...shop, 'src/discount.ts': shop['src/discount.ts'].replace('10;', '11;') }
		]);
		linkModules(dir);
		const r = await crapify(dir, ['--test', 'npx vitest run']);
		expect(r.code).toBe(2);
		expect(r.err).toContain('fails in the copy before any bug is planted');
		expect(r.err).toContain('--copy <path>');
	});

	it('cleans up on Ctrl+C', async () => {
		const dir = makeRepo(['init', shop]);
		linkModules(dir);
		const before = fingerprint(dir);
		const tmp = temp();
		const beds = () => readdirSync(tmp).filter(n => n.startsWith('bed-')).length;
		const start = beds();
		const child = startCrapify(dir, ['--test', 'sleep 20'], { tmp });
		for (let i = 0; i < 100 && beds() === start; i++) await sleep(50);
		await sleep(300);
		const closed = new Promise(resolve => child.on('close', resolve));
		child.kill('SIGINT');
		expect(await closed).toBe(130);
		expect(readdirSync(tmp)).toEqual([]);
		expect(fingerprint(dir)).toEqual(before);
	});
});

describe.concurrent('crapifyme with Python', () => {
	it('tests the copy in a src layout', async () => {
		const dir = makeRepo(['init', bank]);
		const before = fingerprint(dir);
		const r = await crapify(dir, ['--json']);
		expect(r.err).toBe('');
		expect(verdicts(r.out)).toEqual({
			'limits.py:boundary-shifted': ['caught', undefined],
			'limits.py:normalization-dropped': ['missed', true]
		});
		expect(fingerprint(dir)).toEqual(before);
	});
});

describe.concurrent('--from history', () => {
	it('brings back a bug that a commit fixed', async () => {
		const buggy = shop['src/discount.ts'].replace('>=', '>');
		const weak = shop['test/shop.test.ts'].replace('\texpect(discount(100)).toBe(10);\n', '');
		const dir = makeRepo(
			['init', { ...shop, 'src/discount.ts': buggy, 'test/shop.test.ts': weak }],
			[
				'fix: orders of exactly 100 get the discount',
				{ 'src/discount.ts': shop['src/discount.ts'] }
			]
		);
		linkModules(dir);
		const r = await crapify(dir, ['--from', 'history', '--jobs', '1', '--json']);
		const [only] = JSON.parse(r.out).bugs;
		expect(only.bug.title).toContain('orders of exactly 100');
		expect(only.bug.diff).toContain('+\tif (total > 100) return 10;');
		expect(only.results[0]).toMatchObject({ verdict: 'missed', reached: true });
	});
});

describe.concurrent('command line', () => {
	it('explains itself', async () => {
		const dir = makeRepo(['init', { 'README.md': 'x' }]);
		expect((await crapify(dir, ['--help'])).out).toContain('Your files are never changed');
		expect((await crapify(dir, ['logs', 'src/'])).err).toContain('no longer has "logs"');
		expect((await crapify(dir, ['--nope'])).code).toBe(2);
		expect((await crapify(dir, [])).err).toContain('Found nothing to break');
		expect((await crapify(temp(), [])).err).toContain('Not a git repository');
		expect(git(dir, 'status', '--porcelain')).toBe('');
		expect(existsSync(join(dir, '.crapify'))).toBe(false);
	});
});
