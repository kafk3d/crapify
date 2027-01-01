import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { langOf } from './parse.ts';
import { run, tempDir } from './proc.ts';
import { UserError, type Cover } from './types.ts';

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
export const SECRET =
	/(^|\/)(\.env(\..+)?|.*\.(pem|key|p12|pfx|keystore)|id_(rsa|ed25519|ecdsa)|\.npmrc|\.netrc|credentials(\.json)?|.*secrets?\.(json|ya?ml|toml))$/i;
const NOT_SOURCE = [
	/(^|\/)(__tests__|__mocks__|tests?|specs?|e2e|fixtures?|mocks?|testing|node_modules|dist|build|vendor|migrations|generated|__generated__|examples?|docs|scripts|bench(marks?)?)\//,
	/\.(test|spec|e2e|stories|bench|min|gen|generated)\.[^/]+$/,
	/(^|\/)(test_[^/]*|[^/]*_test|conftest|setup|noxfile)\.py$/,
	/(^|\/)(test|[^/]*\.config|\.[^/]*rc)\.[cm]?[jt]sx?$/,
	/_pb2?\.(py|js|ts)$/
];

/** Godot games keep their code in folders like scripts/, which elsewhere hold anything but that. */
const NOT_GAME = /(^|\/)(addons|tests?|docs)\/|(^|\/)test_[^/]*\.gd$|_test\.gd$|^([^/]+\/)?tools\//;

export const isSource = (file: string): boolean => {
	const lang = langOf(file);
	if (lang === 'gdscript') return !NOT_GAME.test(file);
	return lang !== null && !NOT_SOURCE.some(p => p.test(file));
};

const TEST = [
	/(^|\/)(__tests__|tests?|specs?|e2e)\//,
	/\.(test|spec|e2e)\.[^/]+$/,
	/(^|\/)(test_[^/]*|[^/]*_test)\.(py|gd)$/,
	/(^|\/)test\.[cm]?[jt]sx?$/
];

/** A file that holds tests, and not the settings or helpers around them. */
export const isTest = (file: string): boolean =>
	langOf(file) !== null &&
	!/(^|\/)(conftest|setup)\.[^/]+$|\.config\.[^/]+$/.test(file) &&
	TEST.some(p => p.test(file));

/**
 * A view of the user's repository that can be written to freely. New objects and the index live
 * in a temp folder and the user's objects are only read, so their repo never changes.
 */
export class Repo {
	readonly root: string;
	/** Folder inside the repo that the run is limited to, or ''. */
	readonly scope: string;
	readonly head: string;
	/** Commit with the current files, uncommitted work included. */
	snapshot = '';
	private readonly shadow: string;
	private checkouts = 0;

	private constructor(root: string, scope: string, head: string, shadow: string) {
		this.root = root;
		this.scope = scope;
		this.head = head;
		this.shadow = shadow;
	}

	static async open(cwd: string): Promise<Repo> {
		const read = async (...args: string[]) => {
			const r = await run(['git', ...args], {
				cwd,
				env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }
			});
			return r.code === 0 ? r.stdout.trim() : null;
		};
		const root = await read('rev-parse', '--show-toplevel');
		if (!root)
			throw new UserError('Not a git repository. crapify plants bugs in code that git knows.');
		const head = await read('rev-parse', '--verify', 'HEAD');
		if (!head) throw new UserError('This repository has no commits yet.');
		const objects = resolve(cwd, (await read('rev-parse', '--git-path', 'objects'))!);
		const shadow = tempDir('shadow-');
		await run(['git', 'init', '-q', shadow], { cwd: shadow });
		mkdirSync(join(shadow, '.git/objects/info'), { recursive: true });
		writeFileSync(join(shadow, '.git/objects/info/alternates'), `${objects}\n`);
		const prefix = (await read('rev-parse', '--show-prefix')) ?? '';
		const repo = new Repo(root, prefix.replace(/\/$/, ''), head, shadow);
		await repo.takeSnapshot();
		return repo;
	}

	/** Git on the shadow repository. */
	async git(args: string[], options: { index?: string; workTree?: string; input?: string } = {}) {
		const r = await run(['git', '-c', 'core.quotePath=false', ...args], {
			cwd: this.shadow,
			input: options.input,
			env: {
				...process.env,
				GIT_DIR: join(this.shadow, '.git'),
				GIT_WORK_TREE: options.workTree ?? this.root,
				GIT_INDEX_FILE: join(this.shadow, options.index ?? 'index'),
				GIT_AUTHOR_NAME: 'dev',
				GIT_AUTHOR_EMAIL: 'dev@localhost',
				GIT_COMMITTER_NAME: 'dev',
				GIT_COMMITTER_EMAIL: 'dev@localhost'
			}
		});
		if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim()}`);
		return r.stdout;
	}

	private async takeSnapshot(): Promise<void> {
		const list = async (...args: string[]) => {
			const r = await run(['git', ...args, '-z'], {
				cwd: this.root,
				env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }
			});
			return r.stdout.split('\0').filter(Boolean);
		};
		const [changed, untracked] = await Promise.all([
			list('diff', '--name-only', '--no-renames', '--ignore-submodules', this.head),
			list('ls-files', '-o', '--exclude-standard')
		]);
		const files = [...changed, ...untracked.filter(f => !SECRET.test(f) && !f.endsWith('/'))];
		this.snapshot = this.head;
		if (!files.length) return;
		await this.git(['read-tree', this.head]);
		await this.git(['add', '-A', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], {
			input: files.map(f => `:(literal)${f}`).join('\0')
		});
		const tree = (await this.git(['write-tree'])).trim();
		this.snapshot = (
			await this.git(['commit-tree', tree, '-p', this.head, '-m', 'snapshot'])
		).trim();
	}

	async show(commit: string, file: string): Promise<string> {
		return this.git(['show', `${commit}:${file}`]);
	}

	async files(commit: string): Promise<string[]> {
		return (await this.git(['ls-tree', '-r', '-z', '--name-only', commit]))
			.split('\0')
			.filter(Boolean);
	}

	/**
	 * Files of all submodules as they are on disk, by folder. For this repository each of them is no
	 * more than the id of a commit. Null when a submodule has not been checked out.
	 */
	async submodules(within = ''): Promise<Map<string, string[] | null>> {
		const list = async (dir: string, ...args: string[]) => {
			const r = await run(['git', 'ls-files', '-z', ...args], {
				cwd: join(this.root, dir),
				env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }
			});
			return r.stdout.split('\0').filter(Boolean);
		};
		const found = new Map<string, string[] | null>();
		for (const row of await list(within, '-s')) {
			if (!row.startsWith('160000 ')) continue;
			const dir = join(within, row.slice(row.indexOf('\t') + 1));
			if (!existsSync(join(this.root, dir, '.git'))) {
				found.set(dir, null);
				continue;
			}
			const known = await list(dir, '-c');
			const fresh = (await list(dir, '-o', '--exclude-standard')).filter(f => !SECRET.test(f));
			found.set(
				dir,
				[...known, ...fresh].map(f => join(dir, f))
			);
			for (const [path, files] of await this.submodules(dir)) found.set(path, files);
		}
		return found;
	}

	/** Writes the files of a commit into an empty folder, all of them or only those named. */
	async checkout(commit: string, dir: string, only?: string[]): Promise<void> {
		const index = `index-${++this.checkouts}`;
		await this.git(['read-tree', commit], { index, workTree: dir });
		if (only)
			await this.git(['checkout-index', '-f', '-z', '--stdin'], {
				index,
				workTree: dir,
				input: only.join('\0')
			});
		else await this.git(['checkout-index', '-a', '-f'], { index, workTree: dir });
	}

	/** A patch that turns the snapshot's version of these files into the given text. */
	async patchFor(files: Map<string, string>): Promise<string> {
		const index = 'index-patch';
		await this.git(['read-tree', this.snapshot], { index });
		for (const [file, text] of files) {
			const known = await this.git(['ls-files', '-s', '--', `:(literal)${file}`], { index });
			const mode = known.split(' ')[0] || '100644';
			const blob = await this.git(['hash-object', '-w', '--stdin', '--path', file], {
				input: text
			});
			await this.git(['update-index', '--add', '--cacheinfo', `${mode},${blob.trim()},${file}`], {
				index
			});
		}
		return this.git(
			['diff', '--cached', '--no-color', '--no-ext-diff', '--no-renames', this.snapshot],
			{ index }
		);
	}

	async changedLines(base: string, head: string): Promise<Map<string, Set<number>>> {
		const diff = await this.git([
			'diff',
			'-U0',
			'-M',
			'--no-color',
			'--no-ext-diff',
			base,
			head,
			'--',
			...(this.scope ? [this.scope] : [])
		]);
		const changed = new Map<string, Set<number>>();
		let lines: Set<number> | undefined;
		for (const row of diff.split('\n')) {
			if (row.startsWith('+++ ')) {
				const file = row.slice(4).replace(/^b\//, '').replace(/\t$/, '');
				lines = undefined;
				if (file !== '/dev/null' && isSource(file)) changed.set(file, (lines = new Set()));
			}
			const hunk = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(row);
			if (hunk && lines)
				for (let i = 0; i < Number(hunk[2] ?? 1); i++) lines.add(Number(hunk[1]) + i);
		}
		for (const [file, set] of changed) if (!set.size) changed.delete(file);
		return changed;
	}

	private async cover(title: string, base: string, head: string): Promise<Cover> {
		return { title, base, head, lines: await this.changedLines(base, head) };
	}

	private async tryRef(ref: string): Promise<string | null> {
		const r = await run(['git', 'rev-parse', '--verify', '-q', `${ref}^{commit}`], {
			cwd: this.root
		});
		return r.code === 0 ? r.stdout.trim() : null;
	}

	private async mergeBase(ref: string): Promise<string | null> {
		const r = await run(['git', 'merge-base', ref, 'HEAD'], { cwd: this.root });
		return r.code === 0 ? r.stdout.trim() : null;
	}

	/** The change the user is working on right now, or null when there is none. */
	async currentChange(baseRef?: string): Promise<Cover | null> {
		if (baseRef) {
			const base = (await this.tryRef(baseRef)) && (await this.mergeBase(baseRef));
			if (!base) throw new UserError(`Cannot find a common commit with "${baseRef}".`);
			return this.cover(`changes since ${baseRef}`, base, this.snapshot);
		}
		for (const ref of ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master']) {
			if (!(await this.tryRef(ref))) continue;
			const base = await this.mergeBase(ref);
			if (!base || base === this.head) break;
			const cover = await this.cover(`this branch against ${ref}`, base, this.snapshot);
			if (cover.lines.size) return cover;
			break;
		}
		const cover = await this.cover('uncommitted changes', this.head, this.snapshot);
		return cover.lines.size ? cover : null;
	}

	/** Current code that the latest commits touched, going back until there is enough of it. */
	async recentChange(): Promise<Cover> {
		const log = await run(['git', 'rev-list', '--first-parent', '-n', '200', 'HEAD'], {
			cwd: this.root
		});
		const commits = log.stdout.trim().split('\n');
		for (const back of [5, 15, 40, 100, 199]) {
			const base = commits[back];
			if (!base) break;
			const cover = await this.cover(`code from the last ${back} commits`, base, this.snapshot);
			const size = [...cover.lines.values()].reduce((n, s) => n + s.size, 0);
			if (size >= 300) return cover;
		}
		return this.cover('the whole codebase', EMPTY_TREE, this.snapshot);
	}

	/** Recent commits that look like small pull requests. */
	async recentCommits(limit: number): Promise<Cover[]> {
		const log = await run(
			[
				'git',
				'log',
				'--no-merges',
				'-n',
				'400',
				'--format=%H%x00%s',
				...(this.scope ? ['--', this.scope] : [])
			],
			{ cwd: this.root }
		);
		const covers: Cover[] = [];
		for (const row of log.stdout.trim().split('\n')) {
			const [commit, subject] = row.split('\0');
			if (!commit || covers.length >= limit) break;
			const parent = await this.tryRef(`${commit}^`);
			if (!parent) continue;
			const cover = await this.cover(subject || 'Update', parent, commit);
			const size = [...cover.lines.values()].reduce((n, s) => n + s.size, 0);
			if (size >= 15 && size <= 800) covers.push(cover);
		}
		return covers;
	}

	/** Commits that fixed something, newest first. */
	async fixCommits(): Promise<{ commit: string; subject: string }[]> {
		const log = await run(['git', 'log', '--no-merges', '-n', '2000', '--format=%H%x00%s'], {
			cwd: this.root
		});
		return log.stdout
			.split('\n')
			.map(row => {
				const [commit = '', subject = ''] = row.split('\0');
				return { commit, subject };
			})
			.filter(c => /\b(fix(e[sd])?|bugfix|hotfix|regression)\b/i.test(c.subject))
			.slice(0, 200);
	}

	/** Undoes one commit's source changes on top of the snapshot, when they still fit. */
	async undo(commit: string): Promise<{ file: string; before: string; after: string }[] | null> {
		const parent = await this.tryRef(`${commit}^`);
		if (!parent) return null;
		const touched = await this.changedLines(parent, commit);
		const files = [...touched.keys()];
		const size = [...touched.values()].reduce((n, s) => n + s.size, 0);
		if (!files.length || files.length > 3 || size > 40) return null;
		const patch = await this.git([
			'diff',
			'--no-color',
			'--no-ext-diff',
			commit,
			parent,
			'--',
			...files
		]);
		const index = 'index-undo';
		await this.git(['read-tree', this.snapshot], { index });
		try {
			await this.git(['apply', '--cached', '-'], { index, input: patch });
			const changes = [];
			for (const file of files) {
				const before = await this.show(this.snapshot, file);
				const after = await this.git(['show', `:${file}`], { index });
				if (before !== after) changes.push({ file, before, after });
			}
			return changes.length ? changes : null;
		} catch {
			return null;
		}
	}

	/** Ids and path patterns the user has muted. */
	ignored(): (bug: { id: string; file: string }) => boolean {
		const path = join(this.root, '.crapifyignore');
		if (!existsSync(path)) return () => false;
		const rules = readFileSync(path, 'utf8')
			.split('\n')
			.map(l => l.replace(/#.*/, '').trim())
			.filter(Boolean);
		const globs = rules.map(rule => {
			const body = rule
				.replace(/[.+^${}()|[\]\\]/g, '\\$&')
				.replace(/\*\*\/?/g, '\0')
				.replace(/\*/g, '[^/]*')
				.replace(/\0/g, '.*');
			return new RegExp(`^${body}${rule.endsWith('/') ? '' : '(/|$)'}`);
		});
		return bug => rules.includes(bug.id) || globs.some(g => g.test(bug.file));
	}
}
