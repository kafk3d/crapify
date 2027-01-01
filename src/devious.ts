import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { ask, type Agent } from './agents.ts';
import { langOf, parse } from './parse.ts';
import { applyPatch, makeBug } from './plant.ts';
import type { Repo } from './repo.ts';
import { testCommands } from './runners.ts';
import { Testbed } from './testbed.ts';
import { UserError, type Bug, type Cover } from './types.ts';

export interface Idea {
	title: string;
	why: string;
	file: string;
	find: string;
	replace: string;
	test_file: string;
	test_code: string;
}

const SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['bugs'],
	properties: {
		bugs: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['title', 'why', 'file', 'find', 'replace', 'test_file', 'test_code'],
				properties: {
					title: { type: 'string', description: 'The defect in under ten words.' },
					why: {
						type: 'string',
						description: 'One sentence: the input or state, and what goes wrong.'
					},
					file: { type: 'string', description: 'Path from the repository root.' },
					find: { type: 'string', description: 'Exact current code, occurring once in the file.' },
					replace: { type: 'string', description: 'The same code with the bug in it.' },
					test_file: {
						type: 'string',
						description: 'Path of a new test file the existing runner picks up.'
					},
					test_code: {
						type: 'string',
						description: 'A test that passes now and fails with the bug.'
					}
				}
			}
		}
	}
};

function promptFor(diff: string, n: number): string {
	return [
		`This project checks how well its tests and its code review catch mistakes. Write ${n} bugs for that check. ` +
			'They are planted in a throwaway copy, one at a time.',
		'Each bug must be a mistake that a careful engineer could really make in the change below, in lines the change added. ' +
			'The code must still read as natural and intended: no comments about the bug, no odd names. ' +
			'Aim for bugs that take understanding of the surrounding code to see: a broken assumption between two functions, ' +
			'an order of operations, a missed state, a stale value.',
		'The existing tests must still pass with the bug. Prove that it is real with a new test, ' +
			'in the style and the location of the existing tests, that passes on the current code and fails with the bug.',
		'Read the code and the existing tests before you answer.',
		`<change>\n${diff.slice(0, 120_000)}\n</change>`
	].join('\n\n');
}

const COMMENT = /^\s*(\/?\*|\/\/|#|""")/;
const TIDYING = /^(style|docs|chore|ci|build)\b|\b(prettier|eslint|lint|format(ting)?|typo)\b/i;

/** The recent change that left the most code in the project: a one line fix gives an author no room. */
export async function roomiest(repo: Repo): Promise<Cover | undefined> {
	let best: { cover: Cover; size: number } | undefined;
	for (const cover of await repo.recentCommits(20)) {
		if (TIDYING.test(cover.title)) continue;
		let size = 0;
		for (const [file, lines] of cover.lines) {
			const now = new Set((await repo.show(repo.snapshot, file).catch(() => '')).split('\n'));
			const then = (await repo.show(cover.head, file)).split('\n');
			size += [...lines]
				.map(n => then[n - 1] ?? '')
				.filter(l => l.trim() && !COMMENT.test(l) && now.has(l)).length;
		}
		if (size && (!best || size > best.size)) best = { cover, size };
	}
	return best?.cover;
}

/** Accepts an idea only with proof: old tests stay green, and its own test tells the two apart. */
export async function verify(
	repo: Repo,
	cover: Cover,
	bed: Testbed,
	idea: Idea,
	test?: string
): Promise<Bug | string> {
	const lines = cover.lines.get(idea.file);
	if (!lines) return 'not in a changed file';
	const before = bed.read(idea.file);
	const after = applyPatch(before, { file: idea.file, find: idea.find, replace: idea.replace });
	if (after === null || after === before) return 'does not match the code';
	const tree = await parse(after, langOf(idea.file)!);
	const broken = tree.rootNode.hasError;
	tree.delete();
	if (broken) return 'does not parse';
	const rows = before.split('\n');
	const next = after.split('\n');
	const line = rows.findIndex((row, i) => row !== next[i]) + 1;
	const path = normalize(idea.test_file);
	if (isAbsolute(path) || path.startsWith('..') || existsSync(join(bed.dir, path)))
		return 'its test needs a new file inside the project';
	const proof = join(bed.dir, path);
	const withProof = async <T>(task: () => Promise<T>): Promise<T> => {
		mkdirSync(dirname(proof), { recursive: true });
		writeFileSync(proof, idea.test_code);
		try {
			return await task();
		} finally {
			rmSync(proof);
		}
	};
	const bug = makeBug(
		'devious',
		{ operator: 'devious', title: idea.title, why: idea.why, file: idea.file, line, symbol: '' },
		[{ file: idea.file, before, after }]
	);
	if (applyPatch(await repo.show(cover.head, idea.file), bug.patches[0]!) === null)
		return 'does not fit the reviewed change';
	const planted = new Map([[idea.file, after]]);
	let reason = 'the project has no green test run';
	for (const { command, cwd } of testCommands(bed, idea.file, [idea.file], test, repo.scope)) {
		const passes = async () => (await bed.run(command, { cwd, timeout: 300_000 })).code === 0;
		if (!(await passes())) continue;
		if (!(await bed.with(planted, passes))) return 'the existing tests already catch it';
		if (!(await withProof(passes))) {
			reason = 'its proof fails on correct code';
			continue;
		}
		if (await bed.with(planted, () => withProof(passes))) {
			reason = 'its proof passes with the bug too';
			continue;
		}
		return bug;
	}
	return reason;
}

export async function deviousBugs(
	repo: Repo,
	cover: Cover,
	author: Agent,
	n: number,
	options: { test?: string; copy?: string[]; setup?: string; onProgress?: (text: string) => void }
): Promise<{ bugs: Bug[]; rejected: string[]; costUsd: number | null }> {
	const say = options.onProgress ?? (() => {});
	const bed = await Testbed.create(repo, options);
	const diff = await repo.git([
		'diff',
		'--no-color',
		'--no-ext-diff',
		cover.base,
		cover.head,
		'--',
		...cover.lines.keys()
	]);
	say(`${author.name} is writing bugs`);
	const answer = await ask<{ bugs: Idea[] }>(author, promptFor(diff, n + 2), SCHEMA, bed.dir);
	if (!answer.data) throw new UserError(`${author.name} could not write bugs: ${answer.error}`);
	const bugs: Bug[] = [];
	const rejected: string[] = [];
	for (const [i, idea] of answer.data.bugs.entries()) {
		if (bugs.length >= n) break;
		say(`proving the bugs are real (${i + 1}/${answer.data.bugs.length})`);
		const result = await verify(repo, cover, bed, idea, options.test);
		if (typeof result === 'string') rejected.push(`${idea.title}: ${result}`);
		else bugs.push(result);
	}
	return { bugs, rejected, costUsd: answer.costUsd };
}
