#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import pc from 'picocolors';
import { installedAgents, parseAgent, versionOf } from './agents.ts';
import { deviousBugs, roomiest } from './devious.ts';
import { fixTests } from './fix.ts';
import { inGame, isGodot } from './godot.ts';
import { historyBugs } from './history.ts';
import { applyPatch, candidates, pick } from './plant.ts';
import { cleanUp, run } from './proc.ts';
import { Repo } from './repo.ts';
import {
	fixToMarkdown,
	fixToTerminal,
	isCaught,
	summary,
	toCard,
	toDetail,
	toJson,
	toMarkdown,
	toTerminal,
	wasRun
} from './report.ts';
import {
	agentReviewer,
	askWith,
	commandReviewer,
	group,
	place,
	plan,
	reviewCount,
	runReviews,
	type Reviewer
} from './review.ts';
import { last, save, savePatch } from './store.ts';
import { runTests } from './tests.ts';
import {
	NothingToBreak,
	UserError,
	type Bug,
	type BugResult,
	type Cover,
	type FixReport,
	type Report
} from './types.ts';

const { version } = JSON.parse(
	readFileSync(new URL('../package.json', import.meta.url), 'utf8')
) as {
	version: string;
};

const HELP = `
Plants realistic bugs in a copy of your repo and shows who misses them.
Your files are never changed, unless you ask with fix --apply.

  crapifyme                  which bugs do my tests miss? (free, runs locally)
  crapifyme fix              write the missing tests, each proven to catch its bug (uses your agent)
  crapifyme review           which bugs does my AI reviewer miss? (uses your agent)
  crapifyme show [id]        the last report, or one bug with its diff

What to break
  --base <ref>               use the change since this branch or commit
  --from history             bring back bugs that earlier commits fixed
  --bug <id,id>              try bugs from the last report again
  --bugs <n>                 how many to plant (12, or 6 for review)
  --seed <n>                 pick a different set

Tests
  --test <command>           how to run the tests; {file} is the broken file
  --guard <command>          another check to try, such as "npx tsc --noEmit" (repeatable)
  --setup <command>          run once in the copy first, such as "npm run build"
  --copy <path>              bring an ignored file into the copy (repeatable)
  --godot <path>             which Godot to use (default: the one that fits the project)
  --jobs <n>                 copies to test in parallel
  --budget <seconds>         stop planting after this long (300)

Review
  --with <agents>            claude, codex, claude:<model> (default: what is installed)
  --reviewer-cmd <command>   any other reviewer; runs in a repo where main is the base
  --missed                   only bugs that the tests missed in the last report
  --devious                  let an agent write subtle bugs, each proven by a test
  --judge <agent>            who grades the reviews
  --prompt <text>            what to ask the reviewer
  --vanilla                  ignore your own agent settings and instructions
  --yes                      do not ask before using your agents

Fix
  --apply                    add the new tests to your files right away
  --author <agent>           who writes the tests, or the devious bugs

Output
  --json  --md  --card <file.svg>
  --fail-under <percent>     exit with 1 when fewer bugs are caught
`;

const RETIRED: Record<string, string> = {
	comments: 'your formatter or agent',
	logs: 'the noConsole rule in Biome, or no-console in ESLint',
	imports: 'biome check --write',
	svg: 'npx svgo',
	deps: 'npx knip, and npm audit',
	chars: 'the no-irregular-whitespace rule in ESLint',
	base64: 'base64 < file'
};

const options = {
	help: { type: 'boolean', short: 'h' },
	version: { type: 'boolean', short: 'v' },
	base: { type: 'string' },
	from: { type: 'string' },
	bug: { type: 'string' },
	bugs: { type: 'string' },
	seed: { type: 'string' },
	test: { type: 'string' },
	guard: { type: 'string', multiple: true },
	setup: { type: 'string' },
	copy: { type: 'string', multiple: true },
	godot: { type: 'string' },
	jobs: { type: 'string' },
	budget: { type: 'string' },
	with: { type: 'string' },
	'reviewer-cmd': { type: 'string', multiple: true },
	missed: { type: 'boolean' },
	devious: { type: 'boolean' },
	judge: { type: 'string' },
	author: { type: 'string' },
	prompt: { type: 'string' },
	vanilla: { type: 'boolean' },
	apply: { type: 'boolean' },
	yes: { type: 'boolean', short: 'y' },
	json: { type: 'boolean' },
	md: { type: 'boolean' },
	card: { type: 'string' },
	'fail-under': { type: 'string' }
} as const;

type Flags = ReturnType<
	typeof parseArgs<{ options: typeof options; allowPositionals: true }>
>['values'];

function number(
	flags: Flags,
	name: 'bugs' | 'seed' | 'jobs' | 'budget' | 'fail-under',
	fallback: number
): number {
	const raw = flags[name];
	if (raw === undefined) return fallback;
	const value = Number(raw.replace(/(s|%)$/, ''));
	if (!Number.isInteger(value) || value < 0)
		throw new UserError(`--${name} needs a whole number, got "${raw}"`);
	return value;
}

const live = process.stderr.isTTY;
// Set by the GitHub Action, whose log would stay silent for minutes. Not meant for the tests it runs.
const logged = process.env['CRAPIFY_PROGRESS'] === '1';
delete process.env['CRAPIFY_PROGRESS'];
const progress = (text: string): void => {
	if (live) process.stderr.write(`\r\x1b[2K${pc.dim(`${text}…`)}`);
	else if (logged) process.stderr.write(`${text}\n`);
};
const clearProgress = (): void => {
	if (live) process.stderr.write('\r\x1b[2K');
};

/** Bugs of the last report by id, checked against the code as it is now. */
function previous(repo: Repo, ids: string[]): Bug[] {
	const known = last(repo.root)?.bugs.map(b => b.bug) ?? [];
	return ids.map(id => {
		const bug = known.find(b => b.id === id);
		if (!bug)
			throw new UserError(`No bug "${id}" in the last report. See them with: crapifyme show`);
		return bug;
	});
}

async function tests(repo: Repo, flags: Flags, seed: number): Promise<Report> {
	const limit = number(flags, 'bugs', 12);
	let cover: Cover | null = null;
	let bugs: Bug[];
	let title: string;
	const ignored = repo.ignored();
	if (flags.bug) {
		bugs = previous(repo, flags.bug.split(','));
		title = 'the last report';
	} else if (flags.from === 'history') {
		progress('looking for old fixes');
		bugs = (await historyBugs(repo, limit)).filter(b => !ignored(b));
		title = 'places that were fixed before';
		if (!bugs.length) throw new UserError('No past fix can be undone cleanly on the current code.');
	} else {
		if (flags.from) throw new UserError('--from supports only "history"');
		const find = async (c: Cover) => {
			const found: Bug[] = [];
			for (const [file, lines] of await inGame(repo, c.lines))
				found.push(...(await candidates(file, await repo.show(c.head, file), lines)));
			return found.filter(b => !ignored(b));
		};
		progress('looking for places to break');
		cover = await repo.currentChange(flags.base);
		let found = cover ? await find(cover) : [];
		if (!found.length && !flags.base) {
			cover = await repo.recentChange();
			found = await find(cover);
		}
		if (!found.length)
			throw new NothingToBreak(
				'Found nothing to break. crapify works on JavaScript, TypeScript, Python and GDScript code.'
			);
		// Godot refuses some of them later, as types are checked there.
		const spare = found.some(b => isGodot(b.file)) ? Math.ceil(limit / 2) : 0;
		bugs = pick(found, limit + spare, seed);
		title = cover!.title;
	}
	const { results, notes } = await runTests(repo, bugs, {
		test: flags.test,
		guards: flags.guard,
		copy: flags.copy,
		setup: flags.setup,
		jobs: flags.jobs ? Math.max(1, number(flags, 'jobs', 1)) : undefined,
		limit: flags.bug ? undefined : limit,
		budgetMs: number(flags, 'budget', 300) * 1000,
		onProgress: progress
	});
	if (flags.bug && results.some(r => r.results.some(x => x.verdict === 'not-run')))
		notes.push(
			'Code marked as not run has changed since the last report. Run crapifyme again for fresh bugs.'
		);
	return report('tests', repo, seed, [title], results, [], notes);
}

const COST = 'This counts towards the limits of your plan, or uses your API credit.';

async function confirm(question: string, flags: Flags): Promise<void> {
	if (flags.yes) return;
	if (!process.stdin.isTTY || !process.stderr.isTTY)
		throw new UserError(`${question}\nPass --yes to go ahead.`);
	clearProgress();
	const prompt = createInterface({ input: process.stdin, output: process.stderr });
	const answer = await prompt.question(`${question} Go ahead? [y/N] `);
	prompt.close();
	if (!/^y(es)?$/i.test(answer.trim())) throw new UserError('Stopped. Nothing was sent.');
}

async function reviews(repo: Repo, flags: Flags, seed: number): Promise<Report> {
	const limit = number(flags, 'bugs', 6);
	const installed = await installedAgents();
	const commands = flags['reviewer-cmd'] ?? [];
	const specs = flags.with?.split(',') ?? (commands.length ? [] : installed);
	const reviewers: Reviewer[] = commands.map(commandReviewer);
	for (const spec of specs) {
		const reviewer = await agentReviewer(parseAgent(spec), {
			vanilla: flags.vanilla,
			prompt: flags.prompt
		});
		if (!reviewer) throw new UserError(`"${spec}" is not installed or does not start.`);
		reviewers.push(reviewer);
	}
	if (!reviewers.length)
		throw new UserError('No reviewer found. Install claude or codex, or pass --reviewer-cmd.');
	const fallback = installed[0];
	const agentFor = async (spec: string | undefined, job: string) => {
		if (!spec && !fallback) throw new UserError(`${job} needs claude or codex.`);
		const agent = parseAgent(spec ?? fallback!);
		if (spec && !(await versionOf(agent.tool))) throw new UserError(`"${spec}" is not installed.`);
		return agent;
	};
	const judge = await agentFor(flags.judge, 'Grading reviews');
	const notes: string[] = [];
	const current = await repo.currentChange(flags.base);

	let variants;
	if (flags.devious) {
		const author = await agentFor(flags.author, '--devious');
		const cover = current ?? (await roomiest(repo));
		if (!cover) throw new UserError('Found no change to plant bugs in. Point at one with --base.');
		await confirm(
			`${author.name} will write bugs for "${cover.title}" and tests that prove them, which then run in a copy on this machine. Up to ${limit + 1} reviews by each of ${reviewers.map(r => r.name).join(', ')} follow. ${COST}`,
			flags
		);
		const made = await deviousBugs(repo, cover, author, limit, { ...flags, onProgress: progress });
		if (!made.bugs.length)
			throw new UserError(
				`None of the bugs held up:\n${made.rejected.map(r => `- ${r}`).join('\n')}`
			);
		if (made.rejected.length)
			notes.push(`${made.rejected.length} written bugs were thrown out for lack of proof.`);
		variants = group(cover, made.bugs);
	} else if (flags.missed || flags.bug) {
		const ids =
			flags.bug?.split(',') ??
			last(repo.root)
				?.bugs.filter(b =>
					b.results.some(r => r.verdict === 'missed' || r.verdict === 'not-exercised')
				)
				.map(b => b.bug.id) ??
			[];
		if (!ids.length)
			throw new UserError('The last report has no missed bugs. Run crapifyme first.');
		const placed = await place(repo, current, previous(repo, ids).slice(0, limit));
		variants = placed.variants;
		if (placed.homeless.length)
			notes.push(
				`${placed.homeless.length} bugs sit in code that no recent small change touches, so they were left out.`
			);
	} else variants = await plan(repo, current, limit, seed);
	if (!variants.length)
		throw new UserError(
			'Found no change to plant bugs in. Point at one with --base, or commit some code first.'
		);

	if (!flags.devious)
		await confirm(
			`${reviewCount(variants)} reviews by each of ${reviewers.map(r => r.name).join(', ')}, graded by ${judge.name}. ${COST}`,
			flags
		);
	const { results, summaries } = await runReviews(
		repo,
		variants,
		reviewers,
		askWith(judge),
		progress
	);
	const titles = [...new Set(variants.map(v => v.cover.title))];
	return report('review', repo, seed, titles, results, summaries, notes);
}

const gapIn = (b: BugResult): boolean =>
	b.results.some(
		r => r.guard === 'tests' && (r.verdict === 'missed' || r.verdict === 'not-exercised')
	);

/** Bugs that the tests miss: from the last report while it still fits the code, else from a new run. */
async function gaps(repo: Repo, flags: Flags, seed: number): Promise<BugResult[]> {
	const known = last(repo.root)?.bugs ?? [];
	if (flags.bug) {
		const ids = previous(repo, flags.bug.split(',')).map(b => b.id);
		return known.filter(b => ids.includes(b.bug.id));
	}
	const fits = async ({ bug }: BugResult) => {
		for (const patch of bug.patches) {
			const source = await repo.show(repo.snapshot, patch.file).catch(() => '');
			if (applyPatch(source, patch) === null) return false;
		}
		return true;
	};
	const ignored = repo.ignored();
	const open: BugResult[] = [];
	for (const b of known) if (gapIn(b) && !ignored(b.bug) && (await fits(b))) open.push(b);
	if (open.length && !flags.base && !flags.from) return open;
	const fresh = await tests(repo, flags, seed);
	save(repo.root, fresh);
	if (!fresh.bugs.some(wasRun))
		throw new UserError(`No bugs could be tried. ${fresh.notes.join(' ')}`.trim());
	return fresh.bugs.filter(gapIn);
}

async function fix(repo: Repo, flags: Flags, seed: number): Promise<void> {
	const spec = flags.author ?? (await installedAgents())[0];
	if (!spec) throw new UserError('Writing tests needs claude or codex.');
	const author = parseAgent(spec);
	if (!(await versionOf(author.tool))) throw new UserError(`"${spec}" is not installed.`);
	const missed = await gaps(repo, flags, seed);
	const result: FixReport = {
		schema: 1,
		command: 'fix',
		version,
		createdAt: new Date().toISOString(),
		repo: basename(repo.root),
		author: author.name,
		fixes: [],
		patch: '',
		patchFile: null,
		applied: false
	};
	if (missed.length) {
		await confirm(
			`${author.name} will write tests for ${missed.length} ${missed.length === 1 ? 'bug' : 'bugs'} that your tests miss. They run in a copy on this machine. ${COST}`,
			flags
		);
		Object.assign(result, await fixTests(repo, missed, author, { ...flags, onProgress: progress }));
	}
	let problem = '';
	if (result.patch) {
		result.patchFile = savePatch(repo.root, result.patch);
		if (flags.apply) {
			// Git applies all of it or nothing, and refuses when a file has changed in the meantime.
			const r = await run(['git', 'apply', result.patchFile], { cwd: repo.root });
			result.applied = r.code === 0;
			if (!result.applied) problem = r.stderr.trim();
		}
	}
	clearProgress();
	process.stdout.write(
		flags.json
			? `${JSON.stringify(result, null, 2)}\n`
			: flags.md
				? fixToMarkdown(result)
				: fixToTerminal(result, repo.scope ? repo.root : undefined)
	);
	if (problem) throw new UserError(`The tests could not be added to your files: ${problem}`);
}

function report(
	command: Report['command'],
	repo: Repo,
	seed: number,
	cover: string[],
	bugs: BugResult[],
	reviewers: Report['reviewers'],
	notes: string[]
): Report {
	return {
		schema: 1,
		command,
		version,
		createdAt: new Date().toISOString(),
		repo: basename(repo.root),
		seed,
		cover,
		bugs,
		reviewers,
		notes
	};
}

function print(result: Report, flags: Flags): void {
	clearProgress();
	if (flags.card) writeFileSync(flags.card, toCard(result));
	process.stdout.write(
		flags.json ? `${toJson(result)}\n` : flags.md ? toMarkdown(result) : toTerminal(result)
	);
}

async function main(): Promise<number> {
	let parsed;
	try {
		parsed = parseArgs({ options, allowPositionals: true });
	} catch (error) {
		throw new UserError(`${(error as Error).message}\nSee crapifyme --help`);
	}
	const { values: flags, positionals } = parsed;
	const [command = 'tests', id, extra] = positionals;
	if (flags.godot) process.env['CRAPIFY_GODOT'] = resolve(flags.godot);
	if (flags.version) {
		console.log(version);
		return 0;
	}
	if (flags.help || command === 'help') {
		console.log(HELP);
		return 0;
	}
	if (command in RETIRED)
		throw new UserError(
			`crapifyme 2 no longer has "${command}". Use ${RETIRED[command]}, or npx crapifyme@1 ${command} (it can break code, so check the diff).`
		);
	if (!['tests', 'fix', 'review', 'show'].includes(command) || extra || (id && command !== 'show'))
		throw new UserError(`Unknown command "${positionals.join(' ')}". See crapifyme --help`);

	const repo = await Repo.open(process.cwd());
	if (command === 'show') {
		const report = last(repo.root);
		if (!report) throw new UserError('No report yet. Run crapifyme first.');
		if (!id) print(report, flags);
		else {
			const found = report.bugs.find(b => b.bug.id === id);
			if (!found) throw new UserError(`No bug "${id}" in the last report.`);
			console.log(flags.json ? JSON.stringify(found, null, 2) : toDetail(found));
		}
		return 0;
	}
	const seed = number(flags, 'seed', 1);
	if (command === 'fix') {
		await fix(repo, flags, seed);
		return 0;
	}
	const threshold = number(flags, 'fail-under', 0);
	const result = await (command === 'review' ? reviews : tests)(repo, flags, seed);
	save(repo.root, result);
	print(result, flags);
	if (!flags.json && !flags.md && summary(result).missed) {
		const open = result.bugs.find(b => wasRun(b) && !b.results.some(isCaught));
		console.log(pc.dim(`See a bug: npx crapifyme show ${open?.bug.id}`));
		if (command === 'tests') console.log(pc.dim('Write the missing tests: npx crapifyme fix'));
		console.log();
	}
	const { score } = summary(result);
	return threshold && (score === null || score < threshold) ? 1 : 0;
}

for (const [signal, code] of [
	['SIGINT', 130],
	['SIGTERM', 143]
] as const)
	process.on(signal, () => {
		clearProgress();
		cleanUp();
		process.exit(code);
	});

main()
	.catch(error => {
		clearProgress();
		console.error(error instanceof UserError ? error.message : error);
		return error instanceof NothingToBreak ? 3 : 2;
	})
	.then(code => {
		cleanUp();
		process.exitCode = code;
	});
