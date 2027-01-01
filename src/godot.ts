import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { langOf } from './parse.ts';
import { tempDir } from './proc.ts';
import type { Repo } from './repo.ts';
import type { TestCommand } from './runners.ts';
import type { Testbed } from './testbed.ts';
import { UserError, type Bug } from './types.ts';

const here = dirname(fileURLToPath(import.meta.url));
const scripts = [join(here, '../godot'), join(here, '../../godot')].find(existsSync) ?? here;
const quote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

/** The folder of the Godot project that a path belongs to, or null. */
export function projectOf(root: string, path: string): string | null {
	for (let dir = path; ; dir = dirname(dir)) {
		const at = dir === '.' ? '' : dir;
		if (existsSync(join(root, at, 'project.godot'))) return at;
		if (!at) return null;
	}
}

/** The Godot that fits the version in project.godot, from the usual places. */
export function findGodot(project: string): string {
	// A name of its own, as the one given may be a script that reads GODOT to find the real one.
	const given = process.env['CRAPIFY_GODOT'] ?? process.env['GODOT'] ?? process.env['GODOT_BIN'];
	if (given) return given;
	const apps = ['/Applications', join(homedir(), 'Applications')].flatMap(dir =>
		existsSync(dir)
			? readdirSync(dir)
					.filter(name => /^Godot.*\.app$/i.test(name))
					.map(name => join(dir, name, 'Contents/MacOS/Godot'))
			: []
	);
	const onPath = (process.env['PATH'] ?? '')
		.split(delimiter)
		.flatMap(dir => ['godot', 'godot4', 'godot.exe'].map(name => join(dir, name)));
	const found = [...apps, ...onPath].filter(existsSync).map(path => ({
		path,
		version: spawnSync(path, ['--version'], { encoding: 'utf8' }).stdout?.trim() ?? ''
	}));
	const wanted = /config\/features=.*?"(\d+\.\d+)"/.exec(
		readFileSync(join(project, 'project.godot'), 'utf8')
	)?.[1];
	const fits = found.find(f => wanted && f.version.startsWith(`${wanted}.`)) ?? found[0];
	if (!fits)
		throw new UserError('Found no Godot. Say where it is: --godot /path/to/Godot (or set GODOT).');
	return fits.path;
}

/** A home of its own, as the game would otherwise read and overwrite the real savegames. */
export function ownHome(): NodeJS.ProcessEnv {
	const home = tempDir('home-');
	return {
		HOME: home,
		USERPROFILE: home,
		APPDATA: join(home, 'AppData'),
		LOCALAPPDATA: join(home, 'AppData'),
		XDG_DATA_HOME: join(home, '.local/share'),
		XDG_CONFIG_HOME: join(home, '.config'),
		XDG_CACHE_HOME: join(home, '.cache')
	};
}

const TEXT = /\.(gd|tscn|tres|godot|json|cfg)$/;
const isTestName = (file: string): boolean => /(^|\/)test_[^/]*\.gd$|_test\.gd$/i.test(file);

/** Which file of a Godot project names which other ones. Paths are relative to the project. */
export class Graph {
	readonly files: string[];
	private readonly texts = new Map<string, string>();
	private readonly links = new Map<string, string[]>();
	private readonly classes = new Map<string, string>();

	constructor(project: string, files: string[]) {
		this.files = files.filter(f => TEXT.test(f) && existsSync(join(project, f)));
		const uids = new Map<string, string>();
		for (const file of this.files) {
			const text = readFileSync(join(project, file), 'utf8');
			if (text.length > 3_000_000) continue;
			this.texts.set(file, text);
			if (!file.endsWith('.gd')) continue;
			const name = /^class_name\s+(\w+)/m.exec(text)?.[1];
			if (name) this.classes.set(name, file);
			const uid = join(project, `${file}.uid`);
			if (existsSync(uid)) uids.set(readFileSync(uid, 'utf8').trim(), file);
		}
		for (const [, name, file] of this.text('project.godot').matchAll(
			/^(\w+)="\*?res:\/\/([^"]+)"$/gm
		))
			this.classes.set(name!, file!);
		for (const [file, text] of this.texts) {
			const to = new Set<string>();
			for (const [, path] of text.matchAll(/res:\/\/([^"'\s]+)/g)) to.add(path!);
			for (const [uid] of text.matchAll(/uid:\/\/\w+/g)) if (uids.has(uid)) to.add(uids.get(uid)!);
			if (file.endsWith('.gd')) {
				for (const [, path] of text.matchAll(/\b(?:pre)?load\(\s*"([^":]+)"/g))
					to.add(posix.join(posix.dirname(file), path!));
				// Names in comments and strings would tie everything to everything.
				const code = text.replace(/"(?:\\.|[^"\\\n])*"|#.*/g, '');
				for (const [word] of code.matchAll(/\b[A-Z]\w*\b/g))
					if (this.classes.has(word)) to.add(this.classes.get(word)!);
			}
			to.delete(file);
			this.links.set(
				file,
				[...to].filter(t => this.texts.has(t))
			);
		}
	}

	text(file: string): string {
		return this.texts.get(file) ?? '';
	}

	/** How many steps away each file is that `start` needs. */
	distances(...start: string[]): Map<string, number> {
		const far = new Map(start.map(f => [f, 0]));
		const queue = [...start];
		for (let file = queue.shift(); file !== undefined; file = queue.shift())
			for (const next of this.links.get(file) ?? [])
				if (!far.has(next)) {
					far.set(next, far.get(file)! + 1);
					queue.push(next);
				}
		return far;
	}

	/** Files that the game itself loads, and not only tools and tests. Empty when that is unknown. */
	game(): Set<string> {
		const main = /^run\/main_scene="(?:res:\/\/)?([^"]+)"/m.exec(this.text('project.godot'))?.[1];
		if (!main) return new Set();
		const scene = this.texts.has(main) ? [main] : [];
		const found = this.distances(...scene, 'project.godot');
		return scene.length ? new Set(found.keys()) : new Set();
	}

	private extendsOne(file: string, ...names: string[]): boolean {
		for (let at: string | undefined = file, i = 0; at && i < 8; i++) {
			const parent = /^(?:class_name\s+\w+\s+)?extends\s+(?:"(?:res:\/\/)?([^"]+)"|(\w+))/m.exec(
				this.text(at)
			);
			if (!parent) return false;
			if (parent[2] && names.includes(parent[2])) return true;
			const path: string | undefined = parent[1] ?? this.classes.get(parent[2]!);
			if (path && /(^|\/)addons\/gut\/test\.gd$/.test(path)) return names.includes('GutTest');
			at = path;
		}
		return false;
	}

	/** Every test, by the tool that runs it. */
	tests(): { kind: 'gut' | 'gdunit' | 'program'; tests: string[] } | null {
		const own = this.files.filter(f => f.endsWith('.gd') && !f.startsWith('addons/'));
		const gut = own.filter(f => this.extendsOne(f, 'GutTest'));
		if (gut.length) return { kind: 'gut', tests: gut.filter(isTestName) };
		const unit = own.filter(f => this.extendsOne(f, 'GdUnitTestSuite'));
		if (unit.length) return { kind: 'gdunit', tests: unit };
		const tests = own.filter(isTestName).flatMap(file => {
			const scene = file.replace(/\.gd$/, '.tscn');
			if (this.texts.has(scene)) return [scene];
			return this.extendsOne(file, 'SceneTree', 'MainLoop') ? [file] : [];
		});
		return tests.length ? { kind: 'program', tests } : null;
	}
}

interface State {
	green: Record<string, number>;
	red: Record<string, string>;
	skipped: string[];
}

/** What is known about the tests of one Godot project, shared by all copies of it. */
export class GodotSuite {
	private readonly tests: string[];
	private readonly stateFile = join(tempDir('godot-'), 'state.json');
	private readonly command: string;
	readonly kind: string;

	private readonly stop: number;

	private constructor(kind: string, tests: string[], stop: number) {
		this.stop = stop;
		this.kind = kind;
		this.tests = tests;
		this.command = `${quote(process.execPath)} ${quote(join(scripts, 'run.mjs'))}`;
	}

	/** The tests that get to any of these files, the most focused first. */
	static create(graph: Graph, files: string[], stop: number): GodotSuite | null {
		const all = graph.tests();
		if (!all) return null;
		const near = all.tests.flatMap(test => {
			const far = graph.distances(test);
			const steps = files.map(f => far.get(f)).filter(n => n !== undefined);
			return steps.length
				? [
						{
							test,
							steps: Math.min(...steps),
							// Small differences say nothing, so about a quarter more counts as the same.
							reach: Math.round(Math.log(far.size) * 4),
							length: graph.text(test).length
						}
					]
				: [];
		});
		// Scripts answer in seconds, while a scene often plays a part of the game. And a test that loads
		// little checks it closely, while one that loads everything takes long and looks at the whole.
		const isScene = (n: { test: string }) => Number(n.test.endsWith('.tscn'));
		near.sort(
			(a, b) =>
				isScene(a) - isScene(b) || a.reach - b.reach || a.steps - b.steps || a.length - b.length
		);
		return near.length
			? new GodotSuite(
					all.kind,
					near.map(n => `res://${n.test}`),
					stop
				)
			: null;
	}

	get state(): State {
		return existsSync(this.stateFile)
			? (JSON.parse(readFileSync(this.stateFile, 'utf8')) as State)
			: { green: {}, red: {}, skipped: [] };
	}

	testCommand(cwd: string): TestCommand {
		const run = (mode: string, tests: string[]) =>
			[this.command, mode, this.kind, quote(this.stateFile), ...tests.map(quote)].join(' ');
		return {
			label: { gut: 'GUT', gdunit: 'gdUnit4' }[this.kind] ?? 'Godot tests',
			command: run('run', []),
			baseline: run(`learn:${this.stop}`, this.tests),
			cwd,
			only: tests => run('run', tests),
			suite: this,
			again: run(`again:${this.stop}`, [])
		};
	}

	note(): string | null {
		const { green, red, skipped } = this.state;
		const reds = Object.keys(red).length;
		const parts = [];
		if (reds)
			parts.push(
				`${reds} ${reds === 1 ? 'is' : 'are'} red or too slow in the copy, perhaps for lack of a file that git ignores (see --copy)`
			);
		if (skipped.length)
			parts.push(`${skipped.length} did not fit into the time, which --budget extends`);
		if (!parts.length) return null;
		return `Used ${Object.keys(green).length} of ${this.tests.length} Godot tests: ${parts.join(', ')}. The others may notice some of the missed bugs.`;
	}
}

/** Sorts out bugs that Godot would refuse to load: no one could ever ship those. */
export async function compiling(bed: Testbed, project: string, bugs: Bug[]): Promise<Bug[]> {
	const dir = tempDir('variants-');
	const rows: string[] = [];
	const add = (key: string, file: string, text: string) => {
		const path = join(dir, `${rows.length}.gd`);
		writeFileSync(path, text);
		rows.push(`${key}\tres://${posix.relative(project, file)}\t${path}`);
	};
	for (const file of new Set(bugs.map(b => b.file))) {
		add(`clean:${file}`, file, bed.read(file));
		for (const bug of bugs.filter(b => b.file === file)) {
			const text = bed.patched(bug.patches)?.get(file);
			if (text !== undefined) add(bug.id, file, text);
		}
	}
	const list = join(dir, 'list');
	writeFileSync(list, rows.join('\n'));
	place(bed, project, 'check.gd', text =>
		text.replace('OS.get_environment("CRAPIFY_LIST")', JSON.stringify(list))
	);
	const r = await bed.run(
		`${quote(bed.godot!)} --headless --audio-driver Dummy --path . --script res://addons/crapify/check.gd`,
		{ cwd: project, timeout: 120_000 }
	);
	const result = new Map(
		[...r.stdout.matchAll(/^CRAPIFY\t(.+)\t(-?\d+)$/gm)].map(m => [m[1]!, Number(m[2])])
	);
	// When the untouched file is refused here as well, this check says nothing about it.
	return bugs.filter(b => result.get(`clean:${b.file}`) !== 0 || (result.get(b.id) ?? 0) === 0);
}

export function place(
	bed: Testbed,
	project: string,
	name: string,
	change: (text: string) => string
): void {
	const text = change(readFileSync(join(scripts, name), 'utf8'));
	// Strict projects turn warnings into errors, but not for plugins.
	const dir = join(bed.dir, project, 'addons/crapify');
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, name), text);
}

export const isGodot = (file: string): boolean => langOf(file) === 'gdscript';

/**
 * Paths that the game or its tests name, and that git does not have: translations that Godot makes,
 * baked light, large data. Without them many tests fail for a reason that has nothing to do with bugs.
 */
export function named(root: string, project: string, files: string[]): string[] {
	const own = files.map(f => posix.relative(project || '.', f));
	const known = new Set<string>();
	for (const file of own)
		for (let at = file; at !== '.' && !known.has(at); at = posix.dirname(at)) known.add(at);
	const graph = new Graph(join(root, project), own);
	const tests = graph.tests()?.tests ?? [];
	const found = new Set<string>();
	for (const file of new Set([...graph.game(), ...graph.distances(...tests).keys()]))
		for (const [, path] of graph.text(file).matchAll(/res:\/\/([^"'\s]+)/g)) {
			const at = posix.normalize(path!).replace(/\/$/, '');
			if (/^\.\.?(\/|$)|^\.godot(\/|$)/.test(at) || known.has(at)) continue;
			if (existsSync(join(root, project, at))) found.add(posix.join(project, at));
		}
	return [...found];
}

/** In a Godot project, keeps to what the game itself loads, when there is any of that. */
export async function inGame(
	repo: Repo,
	lines: Map<string, Set<number>>
): Promise<Map<string, Set<number>>> {
	const games = new Map<string, Set<string>>();
	let known: string[] | undefined;
	const kept = new Map<string, Set<number>>();
	for (const [file, set] of lines) {
		const project = projectOf(repo.root, dirname(file));
		if (project === null) {
			kept.set(file, set);
			continue;
		}
		// Scripts in other languages next to a game build or check it.
		if (!isGodot(file)) continue;
		const inside = (f: string) => (project ? f.slice(project.length + 1) : f);
		if (!games.has(project)) {
			known ??= await repo.files(repo.snapshot);
			const own = known.filter(f => !project || f.startsWith(`${project}/`)).map(inside);
			games.set(project, new Graph(join(repo.root, project), own).game());
		}
		const game = games.get(project)!;
		if (!game.size || game.has(inside(file))) kept.set(file, set);
	}
	return kept.size ? kept : lines;
}
