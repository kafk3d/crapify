import { existsSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { extend } from '../src/fix.ts';
import { isTest, Repo } from '../src/repo.ts';
import { Testbed } from '../src/testbed.ts';
import { bank, shop } from './fixtures.ts';
import { crapify, fakeBin, fingerprint, git, linkModules, makeRepo, temp } from './helpers.ts';

/** Stand-in for claude: answers by the title of each bug, first with `first`, then with `second`. */
const author = (first: Record<string, object>, second: Record<string, object> = {}) => `
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('9.9 (fake)'); process.exit(); }
const input = require('node:fs').readFileSync(0, 'utf8');
const tests = [...input.matchAll(/<bug number="(\\d+)">\\n([^\\n]*)([\\s\\S]*?)<\\/bug>/g)].flatMap(([, n, title, rest]) => {
  const answers = rest.includes('was turned down') ? ${JSON.stringify(second)} : ${JSON.stringify(first)};
  const key = Object.keys(answers).find(k => title.includes(k));
  return key ? [{ bug: Number(n), harmless: '', doubt: '', file: '', edits: [], ...answers[key] }] : [];
});
console.log(JSON.stringify({ structured_output: { tests } }));
`;
const TEST = 'test/shop.test.ts';
const trims = (expected: string) => ({
	file: TEST,
	edits: [
		{
			find: '',
			replace: `it('ignores spaces around a coupon', () => {\n\texpect(coupon(' A ')).toBe('${expected}');\n});\n`
		}
	]
});
const stock = {
	file: 'test/stock.test.ts',
	doubt: 'Negative stock counts as sold out.',
	edits: [
		{
			find: '',
			replace: `import { expect, it } from 'vitest';\nimport { inStock } from '../src/stock.ts';\n\nit('is out of stock at zero', () => {\n\texpect(inStock(0)).toBe(false);\n});\n`
		}
	]
};
const makeShop = () => {
	const dir = makeRepo(['init', shop]);
	linkModules(dir);
	return dir;
};

describe.concurrent('crapifyme fix', () => {
	it('keeps tests that prove themselves, after one more try, as a patch that applies', async () => {
		const dir = makeShop();
		const bin = fakeBin({
			claude: author(
				{ 'src/coupon.ts': trims(' A '), 'src/stock.ts': stock },
				{ 'src/coupon.ts': trims('A') }
			)
		});
		const cache = temp();
		const start = fingerprint(dir);
		const r = await crapify(dir, ['fix', '--yes', '--json'], { bin, cache });
		expect(r.err).toBe('');
		const report = JSON.parse(r.out);
		expect(report.fixes.map((f: any) => [f.bug.file, f.status, f.file, f.doubt]).sort()).toEqual([
			['src/coupon.ts', 'fixed', TEST, undefined],
			['src/stock.ts', 'fixed', 'test/stock.test.ts', stock.doubt]
		]);
		expect(fingerprint(dir)).toEqual(start);
		expect(report.patch).not.toMatch(/^-(?!--)/m);

		git(dir, 'apply', report.patchFile);
		expect(git(dir, 'status', '--porcelain').split('\n').filter(Boolean)).toEqual([
			` M ${TEST}`,
			'?? test/stock.test.ts'
		]);
		const again = await crapify(dir, ['--json'], { cache });
		expect(JSON.parse(again.out).summary).toMatchObject({ missed: 0 });
	});

	it('adds them to the files with --apply, and says which bugs are harmless', async () => {
		const dir = makeShop();
		const bin = fakeBin({
			claude: author({
				'src/coupon.ts': { harmless: 'Callers trim first.' },
				'src/stock.ts': stock
			})
		});
		const r = await crapify(dir, ['fix', '--yes', '--apply'], { bin });
		expect(r.err).toBe('');
		expect(r.out).toContain('probably harmless: Callers trim first\n');
		expect(r.out).toContain('worth a look: Negative stock counts as sold out\n');
		expect(r.out).toContain('Wrote 1 test that passes on your code and fails with its bug');
		expect(git(dir, 'status', '--porcelain')).toBe('?? test/stock.test.ts\n');
		expect(git(dir, 'diff', '--cached')).toBe('');
	});

	it('says so when --apply meets a file that appeared in the meantime, and overwrites nothing', async () => {
		const dir = makeShop();
		const mine = join(dir, 'test/stock.test.ts');
		const bin = fakeBin({
			claude:
				author({ 'src/stock.ts': stock }) +
				`require('node:fs').writeFileSync(${JSON.stringify(mine)}, 'mine');`
		});
		const r = await crapify(dir, ['fix', '--yes', '--apply', '--json'], { bin });
		expect(r.code).toBe(2);
		expect(r.err).toMatch(/could not be added to your files: .*stock\.test\.ts/);
		expect(JSON.parse(r.out)).toMatchObject({ applied: false });
		expect(readFileSync(mine, 'utf8')).toBe('mine');
	});

	it('turns down tests that prove nothing, weaken others or leave the test files', async () => {
		const dir = makeShop();
		const check = "expect(coupon('A')).toBe('A');";
		const bin = fakeBin({
			claude: author(
				{
					'src/coupon.ts': { file: TEST, edits: [{ find: check, replace: '' }] },
					'src/stock.ts': {
						file: 'src/stock.ts',
						edits: [{ find: '', replace: 'export const x = 1;\n' }]
					}
				},
				{
					'src/coupon.ts': trims(' A '),
					'src/stock.ts': { ...trims('A'), file: 'node_modules/x/test/a.test.ts' }
				}
			)
		});
		const start = fingerprint(dir);
		const r = await crapify(dir, ['fix', '--yes', '--json'], { bin });
		const report = JSON.parse(r.out);
		const reasons = Object.fromEntries(report.fixes.map((f: any) => [f.bug.file, f.reason]));
		expect(reasons['src/coupon.ts']).toMatch(/^it fails on the current code/);
		expect(reasons['src/stock.ts']).toBe('node_modules/x/test/a.test.ts is not a test file');
		expect(report).toMatchObject({ patch: '', patchFile: null, applied: false });
		expect(fingerprint(dir)).toEqual(start);
	});

	it('works in Python and counts a bug that another new test already catches', async () => {
		const { 'tests/test_limits.py': tests, ...rest } = bank;
		const dir = makeRepo([
			'init',
			{
				...rest,
				'src/bank/limits.py': `${bank['src/bank/limits.py']}\n\ndef title(name):\n    return label(name).strip()\n`,
				'tests/test_limits.py': tests
			}
		]);
		const method = {
			file: 'tests/test_limits.py',
			edits: [
				{
					find: '    def test_label(self):\n',
					replace:
						'    def test_spaces(self):\n        self.assertEqual(label(" a "), "a")\n\n    def test_label(self):\n'
				}
			]
		};
		const bin = fakeBin({ claude: author({ 'limits.py': method }) });
		const args = ['fix', '--yes', '--json', '--test', 'python3 -m unittest discover'];
		const report = JSON.parse((await crapify(dir, args, { bin })).out);
		const label = report.fixes.find((f: any) => f.bug.symbol === 'label');
		expect(label).toMatchObject({ status: 'fixed', file: 'tests/test_limits.py' });
		expect(report.patch).toContain('+    def test_spaces(self):');
	});

	it('asks nobody when there is no gap, and nothing without consent', async () => {
		const dir = makeRepo([
			'init',
			{
				...shop,
				[TEST]: `${shop[TEST]}it('trims', () => expect(coupon(' A ')).toBe('A'));\n`,
				...Object.fromEntries(stock.edits.map(e => [stock.file, e.replace]))
			}
		]);
		linkModules(dir);
		const bin = fakeBin({
			claude: `if (process.argv.includes('--version')) console.log('1'); else { console.error('called'); process.exit(1); }`
		});
		const r = await crapify(dir, ['fix'], { bin });
		expect(r).toMatchObject({ code: 0, err: '' });
		expect(r.out).toContain('nothing to fix');

		const gaps = makeShop();
		const asked = await crapify(gaps, ['fix'], { bin });
		expect(asked.code).toBe(2);
		expect(asked.err).toMatch(/claude will write tests for 2 bugs[\s\S]*Pass --yes/);
	});
});

it('only ever adds to a test file', () => {
	const file = 'a\nb\nb\n';
	expect(extend(file, [{ find: 'a', replace: 'a\nx' }])).toEqual({ text: 'a\nx\nb\nb\n' });
	expect(extend(null, [{ find: '', replace: 'new' }])).toEqual({ text: 'new\n' });
	expect(extend(file, [{ find: 'a', replace: 'x' }])).toHaveProperty('problem');
	expect(extend(file, [{ find: 'b', replace: 'bb' }])).toHaveProperty('problem');
	expect(extend(file, [{ find: 'a', replace: 'a' }])).toHaveProperty('problem');
	expect(extend(file, [])).toHaveProperty('problem');
});

it('knows tests from settings and sources', () => {
	for (const f of [
		'test/a.ts',
		'src/a.test.tsx',
		'tests/test_a.py',
		'src/a_test.py',
		'pkg/__tests__/a.js'
	])
		expect(isTest(f), f).toBe(true);
	for (const f of [
		'src/a.ts',
		'vitest.config.ts',
		'tests/conftest.py',
		'test/setup.ts',
		'test/data.json'
	])
		expect(isTest(f), f).toBe(false);
});

it('tells the copy from linked folders outside of it', async () => {
	const dir = makeRepo(['init', { 'a.js': '1', 'test/a.js': '1' }]);
	const outside = temp();
	mkdirSync(join(dir, 'node_modules/pkg'), { recursive: true });
	symlinkSync(outside, join(dir, 'linked'));
	git(dir, 'add', 'linked');
	git(dir, 'commit', '-qm', 'link');
	const bed = await Testbed.create(await Repo.open(dir));
	for (const ok of ['test/b.js', 'new/deep/b.js', 'test/a.js', '..b/c.js'])
		expect(bed.contains(ok), ok).toBe(true);
	for (const bad of [
		'../b.js',
		'test/../../b.js',
		'/tmp/b.js',
		'node_modules/pkg/b.js',
		'linked/b.js',
		'.git/b.js'
	])
		expect(bed.contains(bad), bad).toBe(false);
	expect(existsSync(outside)).toBe(true);
});
