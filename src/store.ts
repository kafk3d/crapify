import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { shortHash } from './plant.ts';
import type { Report } from './types.ts';

// Kept outside the repository, which crapify never writes to.
const fileFor = (root: string, type = 'json'): string =>
	join(
		process.env['XDG_CACHE_HOME'] ?? join(homedir(), '.cache'),
		'crapify',
		`${shortHash(root)}.${type}`
	);

export function save(root: string, report: Report): void {
	try {
		mkdirSync(join(fileFor(root), '..'), { recursive: true });
		writeFileSync(fileFor(root), JSON.stringify(report));
	} catch {
		// Only `show` and `--bug` need it.
	}
}

/** Keeps the tests that `fix` wrote, and returns where. */
export function savePatch(root: string, patch: string): string {
	const path = fileFor(root, 'patch');
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, patch);
	return path;
}

export function last(root: string): Report | null {
	try {
		const report = JSON.parse(readFileSync(fileFor(root), 'utf8')) as Report;
		return report.schema === 1 ? report : null;
	} catch {
		return null;
	}
}
