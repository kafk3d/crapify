import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { jsOperators } from '../src/operators/js.ts';
import { pythonOperators } from '../src/operators/python.ts';
import { parseAgent } from '../src/agents.ts';
import { createTwoFilesPatch } from '../src/diff.ts';
import { applyPatch, candidates, pick, toPatch } from '../src/plant.ts';
import { isSource } from '../src/repo.ts';

async function plant(file: string, source: string, operator: string): Promise<string[]> {
	const bugs = (await candidates(file, source)).filter(b => b.operator === operator);
	return bugs.map(b => applyPatch(source, b.patches[0]!)!);
}

const fn = (body: string) => `async function f(a, b) {\n  ${body}\n}\n`;
const js: [string, string, string][] = [
	['auth-guard-removed', fn('if (!user.isAdmin) return;\n  go();'), fn('go();')],
	['validation-removed', fn('if (a < 0) throw new Error("neg");\n  go();'), fn('go();')],
	['logic-flipped', fn('if (a && b) go();'), fn('if (a || b) go();')],
	['boundary-shifted', fn('return a >= b;'), fn('return a > b;')],
	['await-dropped', fn('await save(a);'), fn('save(a);')],
	[
		'error-swallowed',
		fn('try { go(); } catch (e) {\n    log(e);\n    throw e;\n  }'),
		fn('try { go(); } catch (e) {\n    log(e);\n  }')
	],
	['failures-ignored', fn('await Promise.all(a);'), fn('await Promise.allSettled(a);')],
	['zero-treated-as-missing', fn('return a ?? 10;'), fn('return a || 10;')],
	['truthiness-check', fn('if (a !== undefined) go();'), fn('if (a) go();')],
	['shared-state-mutated', fn('return [...a].sort();'), fn('return a.sort();')],
	['shared-state-mutated', fn('return a.slice().reverse();'), fn('return a.reverse();')],
	['shared-state-mutated', fn('return a.toSorted();'), fn('return a.sort();')],
	['wrong-time-unit', fn('wait(a * 1000);'), fn('wait(a);')],
	['cleanup-removed', fn('go();\n  clearTimeout(a);'), fn('go();')],
	['arguments-swapped', fn('move(a, b);'), fn('move(b, a);')],
	['cache-key-incomplete', fn('const key = `u:${a}:${b}`;'), fn('const key = `u:${a}`;')],
	['local-time', fn('return a.getUTCDate();'), fn('return a.getDate();')],
	[
		'sql-injection',
		fn('db.query("SELECT * FROM u WHERE id = $1", [a]);'),
		fn("db.query(`SELECT * FROM u WHERE id = '${a}'`);")
	],
	['null-access', fn('return a?.name;'), fn('return a.name;')],
	['off-by-one', fn('return a[a.length - 1];'), fn('return a[a.length];')],
	[
		'case-falls-through',
		fn('switch (a) {\n    case 1:\n      go();\n      break;\n    case 2: b();\n  }'),
		fn('switch (a) {\n    case 1:\n      go();\n    case 2: b();\n  }')
	],
	['some-every-mixed-up', fn('return a.some(x => x);'), fn('return a.every(x => x);')],
	['protection-disabled', fn('set({ httpOnly: true });'), fn('set({ httpOnly: false });')],
	['regex-unanchored', fn('return /^[a-z]+$/.test(a);'), fn('return /^[a-z]+/.test(a);')],
	['stale-closure', fn('useEffect(() => {}, [a, b]);'), fn('useEffect(() => {}, [a]);')],
	['normalization-dropped', fn('return a.trim();'), fn('return a;')]
];

const def = (body: string, params = 'a, b') => `async def f(${params}):\n    ${body}\n`;
const py: [string, string, string][] = [
	['auth-guard-removed', def('if not user.is_admin:\n        return\n    go()'), def('go()')],
	['validation-removed', def('if a < 0:\n        raise ValueError(a)\n    go()'), def('go()')],
	['logic-flipped', def('if a and b:\n        go()'), def('if a or b:\n        go()')],
	['boundary-shifted', def('return a < b'), def('return a <= b')],
	['await-dropped', def('await save(a)'), def('save(a)')],
	[
		'error-swallowed',
		def('try:\n        go()\n    except E:\n        raise'),
		def('try:\n        go()\n    except E:\n        pass')
	],
	[
		'failures-ignored',
		def('await asyncio.gather(*a)'),
		def('await asyncio.gather(*a, return_exceptions=True)')
	],
	['zero-treated-as-missing', def('return a if a is not None else 5'), def('return a or 5')],
	['truthiness-check', def('if a is not None:\n        go()'), def('if a:\n        go()')],
	[
		'mutable-default',
		def('if b is None:\n        b = []\n    b.append(a)', 'a, b=None'),
		def('b.append(a)', 'a, b=[]')
	],
	['shared-state-mutated', def('c = a.copy()\n    c.append(1)'), def('c = a\n    c.append(1)')],
	['shared-state-mutated', def('c = copy.deepcopy(a)'), def('c = a')],
	['wrong-time-unit', def('wait(a * 1000)'), def('wait(a)')],
	[
		'lock-removed',
		def('with self.lock:\n        x = 1\n        if x:\n            go()\n    end()'),
		def('x = 1\n    if x:\n        go()\n    end()')
	],
	['arguments-swapped', def('move(a, b)'), def('move(b, a)')],
	['cache-key-incomplete', def('key = f"u:{a}:{b}"'), def('key = f"u:{a}"')],
	['local-time', def('return datetime.now(timezone.utc)'), def('return datetime.now()')],
	[
		'sql-injection',
		def('db.execute("SELECT * FROM u WHERE id = %s", (a,))'),
		def('db.execute(f"SELECT * FROM u WHERE id = \'{a}\'")')
	],
	['off-by-one', def('return range(1, a + 1)'), def('return range(1, a)')],
	['some-every-mixed-up', def('return any(a)'), def('return all(a)')],
	['protection-disabled', def('get(a, verify=True)'), def('get(a, verify=False)')],
	['regex-unanchored', def('return re.fullmatch(a, b)'), def('return re.match(a, b)')],
	['default-dropped', def('return a.get("x", 5)'), def('return a.get("x")')],
	['normalization-dropped', def('return a.strip()'), def('return a')]
];

describe('catalog', () => {
	it.each(js)('js: %s', async (operator, before, after) => {
		expect(await plant('a.js', before, operator)).toEqual([after]);
		expect(await plant('a.ts', before, operator)).toEqual([after]);
		expect(await plant('a.tsx', before, operator)).toEqual([after]);
	});

	it.each(py)('python: %s', async (operator, before, after) => {
		expect(await plant('a.py', before, operator)).toEqual([after]);
	});

	it('has an example for every operator', () => {
		expect(new Set(js.map(c => c[0]))).toEqual(new Set(jsOperators.map(o => o.id)));
		expect(new Set(py.map(c => c[0]))).toEqual(new Set(pythonOperators.map(o => o.id)));
	});

	it('planted Python compiles with a real interpreter', () => {
		const file = join(mkdtempSync(join(tmpdir(), 'ops-')), 'all.py');
		writeFileSync(file, py.map(c => c[2]).join('\n'));
		execFileSync('python3', ['-c', 'import ast,sys; ast.parse(open(sys.argv[1]).read())', file]);
	});
});

describe('stays quiet when the change would be harmless or wrong', () => {
	it.each([
		['zero-treated-as-missing', fn('return a ?? 0;')],
		['zero-treated-as-missing', fn('return a ?? [];')],
		['await-dropped', fn('return await save(a);')],
		['auth-guard-removed', fn('if (!user) { go(); } else { stop(); }')],
		['arguments-swapped', fn('Math.max(a, b);')],
		['arguments-swapped', fn('Math.hypot(a, b);')],
		['cache-key-incomplete', fn('const label = `${a} ${b}`;')],
		['shared-state-mutated', fn('return a.map(x => x).sort();')],
		['shared-state-mutated', fn('const c = a.map(x => x);\n  return [...c].sort();')],
		['case-falls-through', fn('switch (a) { case 1: go(); break; }')],
		['regex-unanchored', fn('return /^a$|^b$/.test(a);')],
		['sql-injection', fn('db.query("SELECT 1 WHERE a = $1 AND b = $2", [a, b]);')]
	])('%s: %s', async (operator, source) => {
		expect(await plant('a.ts', source, operator)).toEqual([]);
	});

	it.each([
		['arguments-swapped', def('with suppress(TypeError, KeyError):\n        go()')],
		['mutable-default', def('if b is None:\n        b = {}\n    go(**b)', 'a, b=None')],
		['shared-state-mutated', def('c = a.copy()\n    return c')],
		['zero-treated-as-missing', def('return a if a is not None else 0')],
		['validation-removed', def('if a:\n        raise E\n    else:\n        go()')],
		['lock-removed', def('with open(a) as f:\n        go(f)')]
	])('python %s: %s', async (operator, source) => {
		expect(await plant('a.py', source, operator)).toEqual([]);
	});
});

describe('harmless bugs found by benchmarks', () => {
	const proto = (value: string) =>
		fn(`const p = ${value};\n  if (p !== null && p !== a) return 1;`);
	const sum = (parameters: string) =>
		`function total(${parameters}) { return 0; }\n${fn('return total(a, b);')}`;

	it.each([
		['truthiness-check', 'a.ts', proto('Object.getPrototypeOf(a)'), proto('a.count')],
		['truthiness-check', 'a.ts', proto('/x/.exec(a)'), proto('a.match(/x/)[1]')],
		['arguments-swapped', 'a.ts', sum('...n: number[]'), sum('x: number, y: number')],
		[
			'boundary-shifted',
			'a.ts',
			fn('if (a > compactionThreshold) go();'),
			fn('if (a > threshold) go();')
		],
		['boundary-shifted', 'a.ts', fn('return a > b ? a : b;'), fn('return a > b ? a : 0;')],
		['boundary-shifted', 'a.ts', fn('if (a > b) { b = a; }'), fn('if (a > b) { b = a + 1; }')],
		['boundary-shifted', 'a.ts', fn('if (a < b) a = b;'), fn('if (a < b) a = b; else go();')],
		[
			'boundary-shifted',
			'a.py',
			def('return a if a > b else b'),
			def('return a if a > b else a - b')
		],
		['boundary-shifted', 'a.py', def('if a > b:\n        b = a'), def('if a > b:\n        b += a')],
		[
			'boundary-shifted',
			'a.py',
			def('if sys.version_info >= (3, 12):\n        go()'),
			def('if a >= b:\n        go()')
		],
		[
			'truthiness-check',
			'a.py',
			def('m = re.match("x", a)\n    if m is not None:\n        go()'),
			def('m = a.count\n    if m is not None:\n        go()')
		],
		[
			'arguments-swapped',
			'a.py',
			`class combine(base):\n    """Adds."""\n\n    def __init__(self, *parts):\n        pass\n\n\n${def('return combine(a, b)')}`,
			`class combine(base):\n    def __init__(self, x, y):\n        pass\n\n\nclass other(base):\n    def __init__(self, *parts):\n        pass\n\n\n${def('return combine(a, b)')}`
		]
	])('%s in %s', async (operator, file, harmless, real) => {
		expect(await plant(file, harmless, operator)).toEqual([]);
		expect(await plant(file, real, operator)).toHaveLength(1);
	});
});

describe('a condition that reads one step past the end', () => {
	// The comparison with the element itself stays fair game, so only the first one is looked at.
	const moved = async (condition: string, file = 'a.ts') => {
		const before = file.endsWith('.py')
			? def(`return ${condition}`)
			: fn(`while (${condition}) i++;`);
		return (await plant(file, before, 'boundary-shifted')).some(after =>
			/^[\s\S]*(while \(|return )(ready && )?\w+ (<=|>=) /.test(after)
		);
	};

	it.each([
		'i < n && list[i] <= x',
		'n > i && list[i] < x',
		'i < list.length && x > list[i]',
		'ready && i < n && list[i] < x',
		'i < n && list[i] < x && go(i)',
		'i < n - 1 && list[i] > list[i + 1]',
		'i > 0 && list[i - 1] > x',
		'slot < slots && map[place(slot)] <= wall[0]'
	])('ends the same way: %s', async condition => {
		expect(await moved(condition)).toBe(false);
	});

	it.each([
		'i < n',
		'i < n || list[i] < x',
		'i < n && list[i] !== x',
		'i < n && list[i].size < x',
		'i < n && go(i) && list[i] < x',
		'i < n && list[j] < x',
		'i < n - 1 && list[i] < x',
		'i < other.length && list[i] < x',
		'i > 0 && list[i] > x'
	])('goes wrong: %s', async condition => {
		expect(await moved(condition)).toBe(true);
	});

	it('is an error in Python', async () => {
		expect(await moved('i < n and a[i] < x', 'a.py')).toBe(true);
	});
});

describe('planting', () => {
	it('writes diffs that git accepts', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'ops-'));
		const git = (...args: string[]) => execFileSync('git', args, { cwd: dir });
		git('init', '-q');
		for (const [i, [operator, before, after]] of py.entries()) {
			const file = `f${i}.py`;
			const [bug] = (await candidates(file, before)).filter(b => b.operator === operator);
			writeFileSync(join(dir, file), before);
			writeFileSync(join(dir, 'p.diff'), `${bug!.diff}\n`);
			git('apply', 'p.diff');
			expect(readFileSync(join(dir, file), 'utf8')).toBe(after);
		}
	});

	it('never touches strings, comments, regexes or JSX text (1.x broke all of them)', async () => {
		const source = [
			'// if (a < b) await x();',
			'const s = "a && b ?? 5";',
			'const t = `x ${g(`// inner a < b`)} y`;',
			'const r = /a<=b[/*]/;',
			'const E = () => <a href="https://x.dev">https://example.com a.trim()</a>;'
		].join('\n');
		expect(await candidates('a.tsx', source)).toEqual([]);
	});

	it('only uses changed lines', async () => {
		const source = fn('if (a < b) go();\n  return a > b;');
		const bugs = await candidates('a.ts', source, new Set([3]));
		expect(bugs.map(b => b.line)).toEqual([3]);
		expect(bugs[0]!.symbol).toBe('f');
	});

	it('patches the right copy when the same code appears twice', async () => {
		const source = fn('x(a < b);') + fn('x(a < b);').replace('f(', 'g(');
		const bugs = (await candidates('a.ts', source)).filter(b => b.operator === 'boundary-shifted');
		const results = bugs.map(b => applyPatch(source, b.patches[0]!)!);
		expect(results[0]!.indexOf('<=')).toBeLessThan(results[0]!.indexOf('g('));
		expect(results[1]!.indexOf('<=')).toBeGreaterThan(results[1]!.indexOf('g('));
		expect(new Set(bugs.map(b => b.id)).size).toBe(2);
	});

	it('keeps quoted code short and on one line', async () => {
		const long = Array.from({ length: 12 }, (_, i) => `part${i}`).join(' &&\n    ');
		const [bug] = await candidates('a.ts', fn(`if (${long}) go();`));
		expect(bug!.why).not.toContain('\n');
		expect(bug!.why.length).toBeLessThan(190);
	});

	it('leaves tests, scripts, configs and generated code alone', () => {
		const skip = [
			'a.test.ts',
			'tests/a.py',
			'test_a.py',
			'scripts/a.ts',
			'vite.config.ts',
			'a.d.ts',
			'dist/a.js',
			'a_pb2.py',
			'a.md'
		];
		expect(skip.filter(isSource)).toEqual([]);
		expect(['src/a.ts', 'a.py', 'contest/a.js', 'src/latest/a.tsx'].filter(isSource)).toHaveLength(
			4
		);
	});

	it('refuses a patch when the code has moved on', () => {
		expect(applyPatch('a\n', { file: 'x', find: 'b', replace: 'c' })).toBeNull();
	});

	it('handles CRLF and non-ASCII source', async () => {
		const source = 'const s = "привет 👋";\r\nfunction f(a, b) {\r\n  return a < b;\r\n}\r\n';
		expect(await plant('a.ts', source, 'boundary-shifted')).toEqual([source.replace('<', '<=')]);
	});

	it('is deterministic per seed and varied', async () => {
		const source = readFileSync(new URL('../src/plant.ts', import.meta.url), 'utf8');
		const all = await candidates('plant.ts', source);
		const ids = (seed: number) => pick(all, 6, seed).map(b => b.id);
		expect(ids(1)).toEqual(ids(1));
		expect(ids(1)).not.toEqual(ids(2));
		expect(new Set(pick(all, 6, 1).map(b => b.operator)).size).toBeGreaterThan(3);
	});
});

describe('gaps crapify found in its own tests', () => {
	it('rejects an agent it does not know', () => {
		expect(() => parseAgent('gemini')).toThrow('Unknown agent "gemini"');
		expect(parseAgent('claude:opus')).toMatchObject({ tool: 'claude', model: 'opus' });
	});

	it('leaves gather alone when its result is used', async () => {
		const used = 'async def f(a):\n\tr = await asyncio.gather(*a)\n\treturn r\n';
		const bugs = await candidates('a.py', used);
		expect(bugs.map(b => b.operator)).not.toContain('failures-ignored');
	});

	it.each([
		['one of two equal lines', 'x\nx\n', 'x\n'],
		['one of three equal lines', 'a\nx\nx\nx\n', 'a\nx\nx\n'],
		['a line added between equal ones', 'x\nx\n', 'x\ny\nx\n']
	])('makes a patch for %s', (_, before, after) => {
		expect(applyPatch(before, toPatch('a.js', before, after))).toBe(after);
	});

	it('keeps a blank line next to a change out of the diff', () => {
		const before = 'a\n\nb\n\nc\n';
		const diff = createTwoFilesPatch('a.js', before, 'a\n\nB\n\nc\n');
		expect(diff.split('\n').filter(l => /^[-+](?![-+])/.test(l))).toEqual(['-b', '+B']);
	});
});
