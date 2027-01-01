import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findGodot, Graph, named, projectOf } from '../src/godot.ts';
import { applyPatch, candidates } from '../src/plant.ts';
import { isSource } from '../src/repo.ts';
import { insertBefore } from '../src/scout.ts';
import { game } from './godot-fixture.ts';
import { crapify, fingerprint, makeRepo, temp, write } from './helpers.ts';

const plant = async (source: string, operator: string) =>
	(await candidates('a.gd', source))
		.filter(b => b.operator === operator)
		.map(b => applyPatch(source, b.patches[0]!)!);

const fn = (...body: string[]) => `func f(a, b, delta):\n${body.map(l => `\t${l}\n`).join('')}`;
const broken: [string, string, string][] = [
	['auth-guard-removed', fn('if not is_multiplayer_authority():', '\treturn', 'go()'), fn('go()')],
	[
		'freed-object-check-removed',
		fn('if not is_instance_valid(a):', '\treturn', 'go()'),
		fn('go()')
	],
	['early-exit-removed', fn('if _dead: return', 'go()'), fn('go()')],
	['early-exit-removed', fn('for i in a:', '\tif i: continue'), fn('for i in a:', '\tpass')],
	['logic-flipped', fn('if a and b:', '\tgo()'), fn('if a or b:', '\tgo()')],
	['boundary-shifted', fn('return a >= b'), fn('return a > b')],
	['delta-dropped', fn('x += speed * delta'), fn('x += speed')],
	['shared-state-mutated', fn('stats = a.stats.duplicate(true)'), fn('stats = a.stats')],
	[
		'shared-state-mutated',
		fn('var c = a.duplicate()', 'c.append(1)'),
		fn('var c = a', 'c.append(1)')
	],
	['signal-not-connected', fn('a.hit.connect(_on_hit)', 'go()'), fn('go()')],
	['signal-not-emitted', fn('died.emit(a)'), fn('pass')],
	['await-dropped', fn('await a.fade(1)'), fn('a.fade(1)')],
	['await-dropped', fn('await a.done', 'go()'), fn('go()')],
	['node-not-freed', fn('a.b.queue_free()', 'go()'), fn('go()')],
	['limit-removed', fn('hp = clampi(hp - a, 0, 100)'), fn('hp = hp - a')],
	['wrong-angle-unit', fn('rotation = deg_to_rad(a)'), fn('rotation = a')],
	['not-normalized', fn('return (a - b).normalized()'), fn('return (a - b)')],
	['local-position', fn('return a.global_position'), fn('return a.position')],
	['whole-number-division', fn('return float(a) / b'), fn('return a / b')],
	['wrong-time-unit', fn('var ms = a * 1000.0'), fn('var ms = a')],
	['arguments-swapped', fn('hurt(a, b)'), fn('hurt(b, a)')],
	['off-by-one', fn('for i in range(a - 1):', '\tgo()'), fn('for i in range(a):', '\tgo()')],
	['default-dropped', fn('return a.get("hp", 5)'), fn('return a.get("hp")')],
	['some-every-mixed-up', fn('return a.any(b)'), fn('return a.all(b)')]
];

describe('GDScript', () => {
	it.each(broken)('%s', async (operator, before, after) => {
		expect(await plant(before, operator)).toContain(after);
	});

	it.each([
		['printing', 'boundary-shifted', fn('print(a > b)')],
		['code outside of functions', 'wrong-angle-unit', 'var x = deg_to_rad(90)\n'],
		['a copy that nobody changes', 'shared-state-mutated', fn('var c = a.duplicate()', 'go(c)')],
		['moving to a global position', 'local-position', fn('a.global_position = b')],
		['a default that compares the same', 'default-dropped', fn('return a.get("x", "") != "b"')],
		['a file format with a token', 'auth-guard-removed', fn('if token != a:', '\treturn')],
		['measured distances', 'boundary-shifted', fn('return a.length() > b')],
		[
			'a cast of what may be a fraction',
			'whole-number-division',
			fn('return float(a.get("x")) / b')
		]
	])('leaves %s alone', async (_, operator, source) => {
		expect(await plant(source, operator)).toEqual([]);
	});

	it('marks a line without tearing an annotation off its statement', async () => {
		const source = fn('go()', '@warning_ignore("integer_division")', 'return a / b');
		expect(await insertBefore(source, 'gdscript', [{ line: 4, text: 'hit()' }])).toBe(
			fn('go()', 'hit()', '@warning_ignore("integer_division")', 'return a / b')
		);
	});

	it('knows game code in scripts/, and leaves plugins and tests alone', () => {
		expect(
			['scripts/hero.gd', 'addons/gut/gut.gd', 'test/a.gd', 'hero_test.gd', 'test_hero.gd'].map(
				isSource
			)
		).toEqual([true, false, false, false, false]);
	});
});

describe('the graph of a Godot project', () => {
	const dir = temp();
	write(dir, {
		...game,
		'hero.gd': 'extends Node\nfunc f():\n\treturn Purse.new() # Saves\n',
		'hero.gd.uid': 'uid://hero1\n',
		'level.tscn': '[ext_resource type="Script" uid="uid://hero1" id="1"]\n',
		'test_gut.gd': 'extends GutTest\n'
	});
	const graph = new Graph(dir, [...Object.keys(game), 'hero.gd', 'level.tscn', 'test_gut.gd']);

	it('follows paths, class names and uids, but not comments', () => {
		expect(Object.fromEntries(graph.distances('level.tscn'))).toEqual({
			'level.tscn': 0,
			'hero.gd': 1,
			'scripts/purse.gd': 2
		});
	});

	it('tells the game from its tools', () => {
		expect([...graph.game()].filter(f => f.endsWith('.gd')).sort()).toEqual([
			'main.gd',
			'scripts/purse.gd',
			'scripts/saves.gd'
		]);
	});

	it('finds tests by what they extend', () => {
		expect(graph.tests()).toEqual({ kind: 'gut', tests: ['test_gut.gd'] });
		expect(new Graph(dir, Object.keys(game)).tests()).toEqual({
			kind: 'program',
			tests: [
				'tests/purse_test.gd',
				'tests/saves_test.gd',
				'tests/never_ends_test.gd',
				'tests/always_red_test.gd'
			]
		});
	});

	it('knows which files outside git the game and its tests name', () => {
		const dir = temp();
		write(dir, {
			'game/project.godot':
				'[application]\nrun/main_scene="res://main.tscn"\n[internationalization]\nlocale/translations=PackedStringArray("res://ui/text.ru.translation")\n',
			'game/main.tscn': '[ext_resource path="res://main.gd"]',
			'game/main.gd':
				'extends Node\nconst BAKE = "res://.cache/bake/"\nconst RUN = "res://../run"\nconst UI = "res://ui/"\nconst GONE = "res://gone.bin"\n',
			'game/tools/look.gd': 'const OUT = "res://captures/"\n',
			'game/tests/a_test.gd': 'extends SceneTree\nconst DATA = "res://data/heights.bin"\n',
			'game/ui/text.csv': '',
			...Object.fromEntries(
				[
					'game/ui/text.ru.translation',
					'game/.cache/bake/sky.bin',
					'game/captures/1.png',
					'game/data/heights.bin',
					'run/a.txt'
				].map(f => [f, 'x'])
			)
		});
		const files = ['project.godot', 'main.tscn', 'main.gd', 'tools/look.gd', 'tests/a_test.gd'];
		expect(
			named(
				dir,
				'game',
				[...files, 'ui/text.csv'].map(f => `game/${f}`)
			).sort()
		).toEqual(['game/.cache/bake', 'game/data/heights.bin', 'game/ui/text.ru.translation']);
	});

	it('finds the project that a file belongs to', () => {
		const outer = temp();
		write(outer, { 'game/project.godot': '', 'game/a/b.gd': '', 'c.gd': '' });
		expect([projectOf(outer, 'game/a'), projectOf(outer, 'game'), projectOf(outer, '.')]).toEqual([
			'game',
			'game',
			null
		]);
	});
});

const godot = (() => {
	const dir = temp();
	writeFileSync(join(dir, 'project.godot'), '');
	try {
		const path = findGodot(dir);
		return spawnSync(path, ['--version']).status === 0 ? path : null;
	} catch {
		return null;
	}
})();

describe('the runner of Godot tests', () => {
	it('drops a suite that never ends and keeps what the others found', () => {
		const dir = temp();
		// Behaves like gdUnit4: names each suite as it starts, and writes the report at the very end.
		write(dir, {
			godot: `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const suites = args.filter((_, i) => args[i - 1] === '--add');
const dir = args[args.indexOf('--report-directory') + 1];
let xml = '';
for (const s of suites) {
	console.log('Run Test Suite: ' + s);
	if (s.includes('endless')) { setInterval(() => {}, 1000); break; }
	const [, folder, name] = /^res:\\/\\/(.*)\\/(.*)\\.gd$/.exec(s);
	xml += '<testsuite id="0" name="' + name + '" package="' + folder + '" failures="' + (name === 'red' ? 1 : 0) + '" errors="0">';
}
if (!suites.some(s => s.includes('endless'))) {
	mkdirSync(dir + '/report_1', { recursive: true });
	writeFileSync(dir + '/report_1/results.xml', xml);
}
`
		});
		chmodSync(join(dir, 'godot'), 0o755);
		const suite = (name: string) => `res://tests/${name}.gd`;
		const learn = (task: string, ...names: string[]) =>
			spawnSync(
				process.execPath,
				['godot/run.mjs', task, 'gdunit', join(dir, 'state.json'), ...names.map(suite)],
				{ env: { ...process.env, CRAPIFY_GODOT: join(dir, 'godot'), CRAPIFY_PATIENCE: '700' } }
			);
		const state = () => JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
		expect(learn('learn:60000', 'first', 'red', 'endless', 'last').status).toBe(0);
		expect(Object.keys(state().green).sort()).toEqual([suite('first'), suite('last')]);
		expect(state().red).toEqual({ [suite('red')]: 'fails', [suite('endless')]: 'took too long' });
		expect(state().skipped).toEqual([]);

		// The second try is for the red one only, as the endless one would take just as long again.
		const again = learn('again:60000');
		expect(String(again.stdout)).not.toContain('endless');
		expect(state().red[suite('red')]).toBe('fails');
	});
});

describe.runIf(godot)('crapifyme in a Godot project', () => {
	it('names the gaps, and keeps away from the project and the savegames', async () => {
		const dir = makeRepo(['init', game]);
		const home = temp();
		mkdirSync(join(home, 'keep'));
		const before = [fingerprint(dir), fingerprint(home)];
		const old = process.env['HOME'];
		process.env['HOME'] = home;
		const r = await crapify(dir, ['--json', '--bugs', '20', '--jobs', '1', '--godot', godot!]);
		process.env['HOME'] = old;
		expect(r.err).toBe('');
		const report = JSON.parse(r.out);
		expect(
			report.bugs
				.map((b: any) => [
					b.bug.file,
					b.bug.symbol,
					b.bug.operator,
					b.results[0].verdict,
					b.results[0].reached
				])
				.sort()
		).toEqual([
			['scripts/purse.gd', 'empty', 'boundary-shifted', 'missed', false],
			['scripts/purse.gd', 'pay', 'boundary-shifted', 'caught', undefined],
			['scripts/purse.gd', 'pay', 'early-exit-removed', 'caught', undefined],
			['scripts/purse.gd', 'share', 'whole-number-division', 'missed', true],
			['scripts/saves.gd', 'write', 'early-exit-removed', 'missed', true],
			['scripts/saves.gd', 'write', 'logic-flipped', 'missed', true]
		]);
		expect(report.notes.join()).toMatch(/Used 2 of 4 Godot tests: 2 are red/);
		expect([fingerprint(dir), fingerprint(home)]).toEqual(before);
		expect(existsSync(join(dir, '.godot'))).toBe(false);
	}, 120_000);

	it('leaves out bugs that Godot does not compile', async () => {
		const source = `class_name Typed
extends RefCounted


func f(name: String, n: int) -> String:
	return g(name, n)


func g(text: String, n: int) -> String:
	return text.repeat(n) if n < 9 else ""
`;
		const test = `extends SceneTree


func _initialize() -> void:
	quit(0 if Typed.new().f("a", 2) == "aa" else 1)
`;
		expect(await plant(source, 'arguments-swapped')).toHaveLength(1);
		const main = game['main.gd'].replace(
			'\n\nfunc',
			'\nconst T: GDScript = preload("res://typed.gd")\n\nfunc'
		);
		const dir = makeRepo(
			['init', { ...game, 'main.gd': main }],
			['typed', { 'typed.gd': source, 'typed_test.gd': test }]
		);
		const r = await crapify(dir, ['--json', '--bugs', '20', '--jobs', '1', '--godot', godot!]);
		expect(r.err).toBe('');
		const typed = JSON.parse(r.out).bugs.filter((b: any) => b.bug.file === 'typed.gd');
		expect(typed.map((b: any) => [b.bug.operator, b.results[0].verdict])).toEqual([
			['boundary-shifted', 'missed']
		]);
		expect(readFileSync(join(dir, 'typed.gd'), 'utf8')).toBe(source);
	}, 120_000);
});
