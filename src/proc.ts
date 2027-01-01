import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const children = new Set<ChildProcess>();
const tempDirs = new Set<string>();

export interface RunResult {
	code: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	ms: number;
}

export interface RunOptions {
	cwd: string;
	env?: NodeJS.ProcessEnv;
	timeout?: number;
	input?: string;
}

const KEEP = 4_000_000;

/** A string runs in the shell; an array runs as is, with no quoting pitfalls. */
export function run(command: string | string[], options: RunOptions): Promise<RunResult> {
	const started = performance.now();
	const [file, ...args] = typeof command === 'string' ? [command] : command;
	const child = spawn(file!, args, {
		cwd: options.cwd,
		env: options.env ?? process.env,
		shell: typeof command === 'string',
		// Its own process group, so a timeout also stops test workers.
		detached: process.platform !== 'win32',
		stdio: ['pipe', 'pipe', 'pipe']
	});
	children.add(child);
	return new Promise(resolve => {
		let stdout = '';
		let stderr = '';
		let timedOut = false;
		child.stdout.setEncoding('utf8').on('data', d => (stdout = (stdout + d).slice(-KEEP)));
		child.stderr.setEncoding('utf8').on('data', d => (stderr = (stderr + d).slice(-KEEP)));
		child.stdin.on('error', () => {});
		child.stdin.end(options.input ?? '');
		const timer = options.timeout
			? setTimeout(() => {
					timedOut = true;
					kill(child);
				}, options.timeout)
			: undefined;
		const finish = (code: number | null) => {
			clearTimeout(timer);
			children.delete(child);
			resolve({ code, stdout, stderr, timedOut, ms: performance.now() - started });
		};
		child.on('error', error => {
			stderr += String(error);
			finish(127);
		});
		child.on('close', finish);
	});
}

function kill(child: ChildProcess): void {
	try {
		if (process.platform === 'win32' || !child.pid) child.kill('SIGKILL');
		else process.kill(-child.pid, 'SIGKILL');
	} catch {
		// Already gone.
	}
}

export function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
	tempDirs.add(dir);
	return dir;
}

export function cleanUp(): void {
	for (const child of children) kill(child);
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
	tempDirs.clear();
}

/** Runs tasks with a fixed set of workers; each worker owns one resource. */
export async function pool<T, W>(
	items: T[],
	workers: W[],
	task: (item: T, worker: W) => Promise<void>
): Promise<void> {
	const queue = [...items];
	await Promise.all(
		workers.map(async worker => {
			for (let item = queue.shift(); item !== undefined; item = queue.shift())
				await task(item, worker);
		})
	);
}
