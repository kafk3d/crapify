import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const project = join(dirname(fileURLToPath(import.meta.url)), '..');
const cli = join(project, 'src/cli.ts');

export const temp = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'crapify-test-')));

export const git = (cwd: string, ...args: string[]): string =>
	execFileSync(
		'git',
		[
			...['user.name=t', 'user.email=t@t', 'commit.gpgsign=false'].flatMap(c => ['-c', c]),
			// Background upkeep would change .git while a test compares it.
			...['maintenance.auto=false', 'gc.auto=0'].flatMap(c => ['-c', c]),
			...args
		],
		{
			cwd,
			encoding: 'utf8'
		}
	);

export function write(dir: string, files: Record<string, string>): void {
	for (const [name, text] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, name)), { recursive: true });
		writeFileSync(join(dir, name), text);
	}
}

export function makeRepo(...commits: [message: string, files: Record<string, string>][]): string {
	const dir = temp();
	git(dir, 'init', '-q', '-b', 'main');
	for (const [message, files] of commits) {
		write(dir, files);
		git(dir, 'add', '-A');
		git(dir, 'commit', '-q', '-m', message);
	}
	return dir;
}

export const linkModules = (dir: string): void =>
	symlinkSync(join(project, 'node_modules'), join(dir, 'node_modules'));

/**
 * Every file with its content and time, `.git` included: nothing may change. Git itself refreshes the
 * time of an object it meets again, so objects are compared by content.
 */
export function fingerprint(dir: string): Record<string, string> {
	const files: Record<string, string> = {};
	const visit = (path: string) => {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink()) files[path] = readlinkSync(path);
		else if (stat.isDirectory()) for (const name of readdirSync(path)) visit(join(path, name));
		else
			files[path] =
				`${stat.mtimeMs} ${createHash('sha256').update(readFileSync(path)).digest('hex')}`;
	};
	visit(dir);
	return files;
}

/** Executable stand-ins that come first on PATH. */
export function fakeBin(scripts: Record<string, string>): string {
	const dir = temp();
	for (const [name, body] of Object.entries(scripts)) {
		writeFileSync(join(dir, name), `#!/usr/bin/env node\n${body}`);
		chmodSync(join(dir, name), 0o755);
	}
	writeFileSync(join(dir, 'package.json'), '{"type":"commonjs"}');
	return dir;
}

interface Options {
	bin?: string;
	cache?: string;
	tmp?: string;
}

export function startCrapify(
	cwd: string,
	args: string[],
	{ bin, cache = temp(), tmp }: Options = {}
) {
	return spawn(process.execPath, [cli, ...args], {
		cwd,
		stdio: ['ignore', 'pipe', 'pipe'],
		env: {
			...process.env,
			XDG_CACHE_HOME: cache,
			NO_COLOR: '1',
			...(tmp ? { TMPDIR: tmp } : {}),
			...(bin ? { PATH: `${bin}${delimiter}${process.env['PATH']}` } : {})
		}
	});
}

export function crapify(cwd: string, args: string[], options?: Options) {
	const child = startCrapify(cwd, args, options);
	let out = '';
	let err = '';
	child.stdout.setEncoding('utf8').on('data', d => (out += d));
	child.stderr.setEncoding('utf8').on('data', d => (err += d));
	return new Promise<{ code: number | null; out: string; err: string }>(resolve =>
		child.on('close', code => resolve({ code, out, err }))
	);
}
