import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { ask, type Agent } from './agents.ts';
import { langOf, parse } from './parse.ts';
import { count } from './plant.ts';
import { isTest, type Repo } from './repo.ts';
import { testCommands, type TestCommand } from './runners.ts';
import { tail, Testbed } from './testbed.ts';
import { UserError, type Bug, type BugResult, type Fix } from './types.ts';

export interface Proposal {
	bug: number;
	harmless: string;
	doubt: string;
	file: string;
	edits: { find: string; replace: string }[];
}

const SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['tests'],
	properties: {
		tests: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['bug', 'harmless', 'doubt', 'file', 'edits'],
				properties: {
					bug: { type: 'integer', description: 'The number of the bug.' },
					harmless: {
						type: 'string',
						description:
							'Only when no test can tell the two versions apart: one sentence that says why. Otherwise empty.'
					},
					doubt: {
						type: 'string',
						description:
							'Only when the current behaviour itself looks wrong: one sentence that says why. Otherwise empty.'
					},
					file: {
						type: 'string',
						description: 'Path of the test file from the repository root. Empty when harmless.'
					},
					edits: {
						type: 'array',
						description: 'Additions to the test file. Empty when harmless.',
						items: {
							type: 'object',
							additionalProperties: false,
							required: ['find', 'replace'],
							properties: {
								find: {
									type: 'string',
									description:
										'Exact text that occurs once in the file. Empty for a new file, or to add at the end.'
								},
								replace: {
									type: 'string',
									description:
										'The same text with the addition. It must still contain all of `find`.'
								}
							}
						}
					}
				}
			}
		}
	}
};

interface Gap {
	n: number;
	bug: Bug;
	/** Do the existing tests run the line at all? */
	reached?: boolean;
	/** What was wrong with the last attempt. */
	problem?: string;
}

function promptFor(gaps: Gap[]): string {
	const list = gaps.map(({ n, bug, reached, problem }) =>
		[
			`<bug number="${n}">`,
			`${bug.title}, ${bug.file}:${bug.line}${bug.symbol ? ` in ${bug.symbol}` : ''}`,
			bug.why,
			reached === true
				? 'The tests run this line, but none of them checks the result.'
				: 'No test gets to this line.',
			bug.diff,
			...(problem ? [`Your last test for this bug was turned down: ${problem}`] : []),
			'</bug>'
		].join('\n')
	);
	return [
		'The tests of this project do not notice the changes below. Each one was planted, one at a time, in a copy of the code. ' +
			'Write a test for each that passes on the current code and fails with that change.',
		'Read the code and the existing tests first. Add to the test file where a maintainer would look for it, ' +
			'in its style and with its helpers, and make a new file only when none fits. Only add: keep all existing tests as they are.',
		'Test behaviour through the code that others call. Name the test after that behaviour, never after the bug. ' +
			'Do not read source files as text, and do not depend on time, network or order. ' +
			'Write no comment about bugs or about this task.',
		'Take the expected value from the docs, the types or the callers. ' +
			'If the current behaviour itself looks wrong, still write the test, and say so in `doubt`.',
		'Some changes make no difference that any caller could see. Say why in `harmless` instead of forcing a test.',
		...list
	].join('\n\n');
}

/** Applies additions only, so that no existing test can be weakened. Returns the problem otherwise. */
export function extend(
	before: string | null,
	edits: Proposal['edits']
): { text: string } | { problem: string } {
	if (!edits.length) return { problem: 'it has no edits' };
	let text = before ?? '';
	for (const { find, replace } of edits) {
		if (!find) {
			text += text && !text.endsWith('\n') ? `\n${replace}` : replace;
			continue;
		}
		if (count(text, find) !== 1)
			return { problem: `this text does not occur exactly once in the file: ${find}` };
		if (!replace.includes(find)) return { problem: 'it changes existing test code' };
		const at = text.indexOf(find);
		text = text.slice(0, at) + replace + text.slice(at + find.length);
	}
	if (text === before) return { problem: 'it changes nothing' };
	return { text: text.endsWith('\n') ? text : `${text}\n` };
}

interface Verdict {
	status: 'fixed' | 'covered' | 'failed';
	reason?: string;
}

/** Holds the copy in which tests pile up one proven test at a time. */
class Workshop {
	readonly added = new Map<string, string>();
	private readonly green = new Map<string, Promise<boolean>>();
	private slowest = 0;
	private readonly repo: Repo;
	private readonly bed: Testbed;
	private readonly test: string | undefined;

	constructor(repo: Repo, bed: Testbed, test?: string) {
		this.repo = repo;
		this.bed = bed;
		this.test = test;
	}

	/** Test commands that pass before anything is changed. */
	private async commands(bug: Bug): Promise<TestCommand[]> {
		const usable: TestCommand[] = [];
		const { bed, repo, test } = this;
		for (const c of testCommands(bed, bug.file, [bug.file], test, repo.scope)) {
			const key = `${c.cwd}\0${c.command}`;
			let green = this.green.get(key);
			if (!green) {
				green = bed.run(c.command, { cwd: c.cwd, timeout: 900_000 }).then(r => {
					this.slowest = Math.max(this.slowest, r.ms);
					return r.code === 0;
				});
				this.green.set(key, green);
			}
			if (await green) usable.push(c);
		}
		return usable;
	}

	private run(c: TestCommand) {
		return this.bed.run(c.command, { cwd: c.cwd, timeout: this.slowest * 4 + 15_000 });
	}

	/** Keeps a test only when it passes on the real code and fails with the bug. */
	async prove(bug: Bug, idea: Proposal): Promise<Verdict> {
		const fail = (reason: string): Verdict => ({ status: 'failed', reason });
		const file = normalize(idea.file);
		if (!this.bed.contains(file) || !isTest(file)) return fail(`${idea.file} is not a test file`);
		const path = join(this.bed.dir, file);
		const before = existsSync(path) ? this.bed.read(file) : null;
		const result = extend(before, idea.edits);
		if ('problem' in result) return fail(result.problem);
		const tree = await parse(result.text, langOf(file)!);
		const broken = tree.rootNode.hasError;
		tree.delete();
		if (broken) return fail('it does not parse');

		const planted = this.bed.patched(bug.patches)!;
		const commands = await this.commands(bug);
		if (!commands.length) return fail('the project has no green test run');
		const withTest = async <T>(task: () => Promise<T>): Promise<T> => {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, result.text);
			try {
				return await task();
			} finally {
				if (before === null) rmSync(path);
				else writeFileSync(path, before);
			}
		};
		const withBug = async (c: TestCommand) =>
			(await this.bed.with(planted, () => this.run(c))).code === 0;
		let reason = '';
		for (const [i, c] of commands.entries()) {
			if (!(await withBug(c))) {
				if (i === 0) return { status: 'covered' };
				// A later command may also lint or check types, which says nothing about the tests.
				continue;
			}
			const problem = await withTest(async () => {
				const clean = await this.run(c);
				if (clean.code !== 0) return `it fails on the current code:\n${tail(clean, 25)}`;
				if (await withBug(c)) return 'it passes with the bug too';
				// A test that only sometimes passes would look like a proof.
				return (await this.run(c)).code === 0 ? '' : 'it does not pass every time';
			});
			if (!problem) {
				mkdirSync(dirname(path), { recursive: true });
				writeFileSync(path, result.text);
				this.added.set(file, result.text);
				return { status: 'fixed' };
			}
			reason ||= problem;
		}
		return fail(reason || 'the tests cannot be told apart from other checks');
	}
}

const ROUNDS = 2;

/** Has an agent write the missing tests, and accepts only those that prove themselves. */
export async function fixTests(
	repo: Repo,
	missed: BugResult[],
	author: Agent,
	options: { test?: string; copy?: string[]; setup?: string; onProgress?: (text: string) => void }
): Promise<{ fixes: Fix[]; patch: string }> {
	const say = options.onProgress ?? (() => {});
	say('copying the project');
	const bed = await Testbed.create(repo, options);
	const shop = new Workshop(repo, bed, options.test);
	const fixes = new Map<string, Fix>();
	let open: Gap[] = [];
	for (const [i, { bug, results }] of missed.entries()) {
		const reached = results.find(r => r.guard === 'tests')?.reached;
		if (bed.patched(bug.patches)) open.push({ n: i + 1, bug, reached });
		else fixes.set(bug.id, { bug, status: 'failed', reason: 'this code has changed since' });
	}
	for (let round = 1; round <= ROUNDS && open.length; round++) {
		say(`${author.name} is writing ${round === 1 ? 'tests' : 'better tests'}`);
		const answer = await ask<{ tests: Proposal[] }>(author, promptFor(open), SCHEMA, bed.dir);
		if (!answer.data) {
			if (round === 1) throw new UserError(`${author.name} could not write tests: ${answer.error}`);
			break;
		}
		const next: Gap[] = [];
		for (const [i, gap] of open.entries()) {
			say(`proving the tests (${i + 1}/${open.length})`);
			const { bug } = gap;
			const idea = answer.data.tests.find(t => t.bug === gap.n);
			if (idea?.harmless.trim()) {
				fixes.set(bug.id, { bug, status: 'harmless', reason: idea.harmless.trim() });
				continue;
			}
			const verdict: Verdict = idea
				? await shop.prove(bug, idea)
				: { status: 'failed', reason: 'the agent wrote no test for it' };
			const fix: Fix = { bug, ...verdict };
			if (verdict.status === 'fixed') {
				fix.file = normalize(idea!.file);
				if (idea!.doubt.trim()) fix.doubt = idea!.doubt.trim();
			}
			fixes.set(bug.id, fix);
			if (verdict.status === 'failed') next.push({ ...gap, problem: verdict.reason });
		}
		open = next;
	}
	return {
		fixes: missed.map(m => fixes.get(m.bug.id)!),
		patch: shop.added.size ? await repo.patchFor(shop.added) : ''
	};
}
