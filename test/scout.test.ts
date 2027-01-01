import { execFileSync, spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { candidates } from '../src/plant.ts';
import { Repo } from '../src/repo.ts';
import { insertBefore, Scout } from '../src/scout.ts';
import { Testbed } from '../src/testbed.ts';
import { shop } from './fixtures.ts';
import { crapify, linkModules, makeRepo } from './helpers.ts';

const hasPytest = spawnSync('python3', ['-m', 'pytest', '--version']).status === 0;
const { 'package.json': manifest, '.gitignore': gitignore } = shop;
const project = (files: Record<string, string>) => {
	const dir = makeRepo(['init', { 'package.json': manifest, '.gitignore': gitignore, ...files }]);
	linkModules(dir);
	return dir;
};
const verdicts = async (dir: string) => {
	const r = await crapify(dir, ['--json']);
	expect(r.err).toBe('');
	return JSON.parse(r.out).bugs.map((b: any) => [
		b.bug.operator,
		b.results[0].verdict,
		b.results[0].reached
	]);
};

describe('insertBefore', () => {
	const at = (source: string, line: number, text: string, lang: 'javascript' | 'python') =>
		insertBefore(source, lang, [{ line, text }]);

	it('is safe in code without semicolons', async () => {
		const source = 'function f(a) {\n  go()\n  return a\n}\n';
		const mark = 'void (0,eval)("hit()");';
		const out = (await at(source, 3, mark, 'javascript'))!;
		const calls: string[] = [];
		const go = () => void calls.push('go');
		(globalThis as any).hit = () => calls.push('hit');
		expect(new Function('go', `${out}return f(1)`)(go)).toBe(1);
		expect(calls).toEqual(['go', 'hit']);
	});

	it('gives compound statements in Python a line of their own', async () => {
		const source = 'def f(a):\n    if a:\n        return 1\n    return 2\n';
		expect(await at(source, 2, 'hit()', 'python')).toBe(
			'def f(a):\n    hit()\n    if a:\n        return 1\n    return 2\n'
		);
	});

	it('leaves code outside of blocks alone', async () => {
		expect(await at('const f = a => a ?? 1;\n', 1, 'hit();', 'javascript')).toBeNull();
	});
});

it('learns which pytest test gets to a bug, and when nobody can tell', async () => {
	const dir = makeRepo([
		'init',
		{ 'm.py': 'def f(a, b):\n    return a <= b\n\n\ndef g(a, b):\n    return a <= b\n' }
	]);
	const repo = await Repo.open(dir);
	const bed = await Testbed.create(repo);
	const bugs = await candidates('m.py', bed.read('m.py'));
	expect(bugs).toHaveLength(2);
	const scout = await Scout.create(bed, bugs);
	const call = (code: string, test?: string) =>
		bed.with(scout.files, async () =>
			execFileSync('python3', ['-c', `import m\n${code}`], {
				cwd: bed.dir,
				encoding: 'utf8',
				env: { PATH: process.env['PATH'], ...(test ? { PYTEST_CURRENT_TEST: test } : {}) }
			})
		);
	expect(await call('print([m.f(i, 2) for i in range(4)])', 't.py::test[a (b)-1] (call)')).toBe(
		'[True, True, True, False]\n'
	);
	expect([...scout.take(bed, '')]).toEqual([[bugs[0]!.id, new Set(['t.py::test[a (b)-1]'])]]);
	await call('m.g(1, 2)');
	expect([...scout.take(bed, '')]).toEqual([[bugs[1]!.id, new Set([''])]]);
});

describe.concurrent('choosing tests', () => {
	it('still counts a bug that only a test in another process notices', async () => {
		const dir = project({
			'src/small.js': 'export function small(a) {\n\treturn a < 10;\n}\n',
			'test/runs.test.js': `import { it } from 'vitest';\nimport { small } from '../src/small.js';\nit('runs', () => void small(1));\n`,
			'test/process.test.js': `import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { small } from '../src/small.js';
it('has a border', () => {
	const code = 'import("./src/small.js").then(m => console.log(m.small(10)))';
	expect(typeof small).toBe('function');
	expect(execFileSync('node', ['-e', code], { encoding: 'utf8' })).toBe('false\\n');
});
`
		});
		expect(await verdicts(dir)).toEqual([['boundary-shifted', 'caught', undefined]]);
	});

	it('looks further when the narrowed run has no test for the file', async () => {
		const dir = project({
			'src/small.js': 'export function small(a) {\n\treturn a < 10;\n}\n',
			'src/other.js': 'export function other(a) {\n\treturn a > 10;\n}\n',
			'test/both.test.js': `import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { other } from '../src/other.js';
it('has borders', () => {
	expect(other(10)).toBe(false);
	const code = 'import("./src/small.js").then(m => console.log(m.small(10)))';
	expect(execFileSync('node', ['-e', code], { encoding: 'utf8' })).toBe('false\\n');
});
`
		});
		expect(await verdicts(dir)).toEqual([
			['boundary-shifted', 'caught', undefined],
			['boundary-shifted', 'caught', undefined]
		]);
	});

	it('tries all tests before it says that nobody noticed', async () => {
		const dir = project({
			'src/small.js': 'export function small(a) {\n\treturn a < 10;\n}\n',
			// Imports the file, and so the only one that the runner takes for related.
			'test/near.test.js': `import { expect, it } from 'vitest';
import { small } from '../src/small.js';
it('works', () => expect(small(1)).toBe(true));
`,
			'test/far.test.js': `import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
it('has a border', () => {
	const code = 'import("./src/small.js").then(m => console.log(m.small(10)))';
	expect(execFileSync('node', ['-e', code], { encoding: 'utf8' })).toBe('false\\n');
});
`
		});
		expect(await verdicts(dir)).toEqual([['boundary-shifted', 'caught', undefined]]);
	});

	// CI has pytest, so that this never goes unnoticed there.
	it.skipIf(!process.env['GITHUB_ACTIONS'] && !hasPytest)('runs pytest', async () => {
		const dir = makeRepo([
			'init',
			{
				'pyproject.toml': '[project]\nname = "x"\nversion = "1"\n',
				'src/limits.py':
					'def allowed(a, b):\n    return a <= b\n\n\ndef near(a, b):\n    return a < b\n\n\ndef clean(a):\n    return a.strip()\n',
				'tests/test_limits.py': `import pytest
from limits import allowed, clean, near


@pytest.mark.parametrize("a", [4, 5])
def test_allowed(a):
    assert allowed(a, 5)


def test_near():
    assert near(1, 5)


def test_clean():
    assert clean(" a ") == "a"
`
			}
		]);
		const r = await crapify(dir, ['--json']);
		expect(r.err).toBe('');
		const found = JSON.parse(r.out).bugs.map((b: any) => [
			b.bug.symbol,
			b.results[0].verdict,
			b.results[0].reached
		]);
		expect(found.sort()).toEqual([
			['allowed', 'caught', undefined],
			['clean', 'caught', undefined],
			['near', 'missed', true]
		]);
	});

	it('copes with tests that look at the source', async () => {
		const dir = project({
			'src/small.js': 'export function small(a) {\n\treturn a < 10;\n}\n',
			'test/small.test.js': `import { expect, it } from 'vitest';
import { small } from '../src/small.js';
it('is short', () => {
	expect(small.toString()).not.toContain('eval');
	expect(small(1)).toBe(true);
});
`
		});
		expect(await verdicts(dir)).toEqual([['boundary-shifted', 'missed', true]]);
	});

	it('does not take a run that fails without the other tests for a catch', async () => {
		const dir = project({
			'src/small.js': 'export function small(a) {\n\treturn a < 10;\n}\n',
			'src/other.js': 'export const other = 1;\n',
			// Stands for a coverage limit: fails unless all test files take part.
			'vitest.config.js': `export default { test: { reporters: [{ onTestRunEnd(modules) { if (modules.length < 2) process.exitCode = 1; } }] } };
`,
			'test/a.test.js': `import { it } from 'vitest';\nimport { small } from '../src/small.js';\nit('runs', () => void small(1));\n`,
			'test/b.test.js': `import { it } from 'vitest';\nimport * as all from '../src/small.js';\nit('loads', () => void all);\n`
		});
		expect(await verdicts(dir)).toEqual([['boundary-shifted', 'missed', true]]);
	});

	it('knows that tests run a line without checking it', async () => {
		const dir = project({
			'src/small.js': 'export function small(a) {\n\treturn a < 10;\n}\n',
			'test/small.test.js': `import { expect, it } from 'vitest';\nimport { small } from '../src/small.js';\nit('works', () => expect(small(1)).toBe(true));\n`
		});
		expect(await verdicts(dir)).toEqual([['boundary-shifted', 'missed', true]]);
	});
});
