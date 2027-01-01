import {
	constants,
	copyFileSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import {
	basename,
	delimiter,
	dirname,
	isAbsolute,
	join,
	normalize,
	relative,
	sep
} from 'node:path';
import { findGodot, isGodot, named, ownHome, projectOf } from './godot.ts';
import { applyPatch } from './plant.ts';
import { run, tempDir, type RunResult } from './proc.ts';
import { SECRET, type Repo } from './repo.ts';
import { UserError, type Patch } from './types.ts';

const TOOL_CACHES = new Set(['.cache', '.vite', '.vitest', '.vite-temp']);

/** A disposable copy of the project in which tests can run. */
export class Testbed {
	readonly dir: string;
	private readonly repo: Repo;
	private venv: string | null = null;
	/** The Godot to run, when this is a Godot project. */
	godot: string | null = null;
	private home: NodeJS.ProcessEnv = {};
	/** Submodules that the user has not checked out, so that their folders are empty here too. */
	readonly missing: string[] = [];

	private constructor(repo: Repo, dir: string) {
		this.repo = repo;
		this.dir = dir;
	}

	static async create(
		repo: Repo,
		options: { copy?: string[]; setup?: string } = {}
	): Promise<Testbed> {
		const bed = new Testbed(repo, join(tempDir('bed-'), basename(repo.root)));
		mkdirSync(bed.dir);
		const game = projectOf(repo.root, repo.scope || '.');
		if (game !== null) await bed.cloneGame(game);
		else await repo.checkout(repo.snapshot, bed.dir);
		const submodules = await repo.submodules();
		for (const [dir, files] of submodules) {
			if (game && !dir.startsWith(`${game}/`)) continue;
			if (files) bed.clone(files);
			else bed.missing.push(dir);
		}
		const packages = [...(await repo.files(repo.snapshot)), ...[...submodules.values()].flat()]
			.filter(f => f !== null)
			.filter(f => basename(f) === 'package.json')
			.map(f => dirname(f));
		for (const dir of new Set(['.', ...packages])) bed.linkModules(dir);
		for (const name of ['.venv', 'venv']) {
			const real = [join(repo.root, repo.scope, name), join(repo.root, name)].find(p =>
				existsSync(join(p, 'pyvenv.cfg'))
			);
			if (real && !bed.venv) bed.venv = real;
		}
		for (const path of options.copy ?? []) {
			const from = join(repo.root, path);
			if (!existsSync(from)) throw new UserError(`--copy ${path}: no such file in the repository`);
			cpSync(from, join(bed.dir, path), { recursive: true, mode: constants.COPYFILE_FICLONE });
		}
		if (game !== null) await bed.importGame(game);
		if (options.setup) {
			const r = await bed.run(options.setup, { timeout: 600_000 });
			if (r.code !== 0) throw new UserError(`--setup failed:\n${tail(r)}`);
		}
		return bed;
	}

	/** Copies files as they are on disk, without using space where the disk can share it. */
	private clone(files: string[]): void {
		const made = new Set<string>();
		for (const file of files) {
			const from = join(this.repo.root, file);
			const to = join(this.dir, file);
			const stat = lstatSync(from, { throwIfNoEntry: false });
			if (!stat?.isFile() && !stat?.isSymbolicLink()) continue;
			if (!made.has(dirname(to))) mkdirSync(dirname(to), { recursive: true });
			made.add(dirname(to));
			if (stat.isSymbolicLink()) symlinkSync(readlinkSync(from), to);
			else copyFileSync(from, to, constants.COPYFILE_FICLONE);
		}
	}

	/**
	 * Games are large, so the files are cloned instead of written again, which takes no time and no
	 * space on most disks. Code comes from the snapshot, as it may change while this runs.
	 */
	private async cloneGame(game: string): Promise<void> {
		const { root, snapshot } = this.repo;
		const within = (f: string) => !game || f.startsWith(`${game}/`);
		const files = (await this.repo.files(snapshot)).filter(within);
		// Plugins with compiled parts often stay out of git, and nothing loads without them.
		const wanted = [join(game, 'addons'), ...named(root, game, files)];
		const ignored = await run(
			['git', 'ls-files', '-o', '-i', '--exclude-standard', '-z', '--', ...wanted],
			{ cwd: root, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '1' } }
		);
		this.clone(files.filter(f => !isGodot(f)));
		this.clone(ignored.stdout.split('\0').filter(f => f && !SECRET.test(f)));
		await this.repo.checkout(snapshot, this.dir, files.filter(isGodot));
	}

	/** Gets the imported pictures and sounds from the user's project, or has Godot make them. */
	private async importGame(game: string): Promise<void> {
		this.godot = findGodot(join(this.repo.root, game));
		this.home = { ...ownHome(), CRAPIFY_GODOT: this.godot };
		const cache = join(this.repo.root, game, '.godot');
		if (existsSync(cache)) {
			cpSync(cache, join(this.dir, game, '.godot'), {
				recursive: true,
				mode: constants.COPYFILE_FICLONE,
				filter: path => !/[\\/]\.godot[\\/]editor$/.test(path)
			});
			return;
		}
		await this.run(`"$CRAPIFY_GODOT" --headless --path . --import`, {
			cwd: game,
			timeout: 900_000
		});
	}

	/**
	 * Links packages one by one into a fresh node_modules. Tool caches then land in the copy, and
	 * workspace packages resolve to the copy instead of the original source.
	 */
	private linkModules(dir: string): void {
		const from = join(this.repo.root, dir, 'node_modules');
		const to = join(this.dir, dir, 'node_modules');
		if (!existsSync(from) || existsSync(to) || !existsSync(dirname(to))) return;
		const link = (source: string, target: string) => {
			let real = source;
			if (lstatSync(source).isSymbolicLink()) {
				if (!existsSync(source)) return;
				const resolved = realpathSync(source);
				const inside = relative(realpathSync(this.repo.root), resolved);
				if (!inside.startsWith('..') && !inside.split(sep).includes('node_modules'))
					real = join(this.dir, inside);
			}
			symlinkSync(real, target, 'junction');
		};
		mkdirSync(to);
		for (const name of readdirSync(from)) {
			if (TOOL_CACHES.has(name)) continue;
			if (!name.startsWith('@')) {
				link(join(from, name), join(to, name));
				continue;
			}
			mkdirSync(join(to, name));
			for (const inner of readdirSync(join(from, name)))
				link(join(from, name, inner), join(to, name, inner));
		}
	}

	get python(): string {
		return this.venv ? join(this.venv, 'bin', 'python') : 'python3';
	}

	run(command: string, options: { cwd?: string; timeout?: number } = {}): Promise<RunResult> {
		const cwd = join(this.dir, options.cwd ?? '');
		const env: NodeJS.ProcessEnv = {
			...process.env,
			...this.home,
			CI: '1',
			NO_COLOR: '1',
			PYTHONDONTWRITEBYTECODE: '1',
			// Comes before an editable install of the original code.
			PYTHONPATH: [join(cwd, 'src'), cwd, process.env['PYTHONPATH']].filter(Boolean).join(delimiter)
		};
		delete env['FORCE_COLOR'];
		// Set when crapify itself runs under a test runner, which would confuse the nested one.
		for (const key of Object.keys(env))
			if (/^(VITEST|JEST_WORKER_ID|NODE_TEST_CONTEXT|NODE_V8_COVERAGE)/.test(key)) delete env[key];
		if (this.venv) {
			env['VIRTUAL_ENV'] = this.venv;
			env['PATH'] = `${join(this.venv, 'bin')}${delimiter}${env['PATH']}`;
		}
		return run(command, { cwd, env, timeout: options.timeout });
	}

	read(file: string): string {
		return readFileSync(join(this.dir, file), 'utf8');
	}

	/** Runs a task with changed files in place and always puts the originals back. */
	async with<T>(files: Map<string, string>, task: () => Promise<T>): Promise<T> {
		const originals = new Map([...files.keys()].map(f => [f, readFileSync(join(this.dir, f))]));
		try {
			for (const [file, text] of files) writeFileSync(join(this.dir, file), text);
			return await task();
		} finally {
			for (const [file, text] of originals) writeFileSync(join(this.dir, file), text);
		}
	}

	/** Is this path, named by an agent, really in the copy? Dependencies are links to the originals. */
	contains(path: string): boolean {
		if (isAbsolute(path)) return false;
		const parts = normalize(path).split(sep);
		if (parts.some(p => p === '..' || p === '.git' || p === 'node_modules')) return false;
		let at = join(this.dir, path);
		while (!lstatSync(at, { throwIfNoEntry: false })) at = dirname(at);
		if (!existsSync(at)) return false;
		const inside = relative(realpathSync(this.dir), realpathSync(at));
		return !isAbsolute(inside) && inside.split(sep)[0] !== '..';
	}

	patched(patches: Patch[]): Map<string, string> | null {
		const files = new Map<string, string>();
		for (const patch of patches) {
			const next = applyPatch(files.get(patch.file) ?? this.read(patch.file), patch);
			if (next === null) return null;
			files.set(patch.file, next);
		}
		return files;
	}
}

export const tail = (r: RunResult, lines = 15): string =>
	`${r.stdout}\n${r.stderr}`.trim().split('\n').slice(-lines).join('\n');
