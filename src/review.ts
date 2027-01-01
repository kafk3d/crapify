import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ask, review, reviewWithCommand, versionOf, type Agent, type Answer } from './agents.ts';
import { grade, type Ask, type Grade, type Ruling } from './judge.ts';
import { applyPatch, candidates, pick } from './plant.ts';
import { pool, run, tempDir } from './proc.ts';
import type { Repo } from './repo.ts';
import type { Bug, BugResult, Cover, GuardResult, ReviewerSummary } from './types.ts';

export interface Variant {
	cover: Cover;
	/** Empty for the clean twin. */
	bugs: Bug[];
}

export interface Reviewer {
	name: string;
	version: string;
	review(dir: string): Promise<Answer>;
}

export async function agentReviewer(
	agent: Agent,
	options: { vanilla?: boolean; prompt?: string }
): Promise<Reviewer | null> {
	const version = await versionOf(agent.tool);
	if (!version) return null;
	return { name: agent.name, version, review: dir => review(agent, dir, options) };
}

export const commandReviewer = (command: string): Reviewer => ({
	name: command.split(/\s+/).slice(0, 2).join(' '),
	version: '',
	review: dir => reviewWithCommand(command, dir)
});

export const askWith =
	(agent: Agent): Ask =>
	(prompt, schema) =>
		ask<Ruling>(agent, prompt, schema);

async function catalogFor(repo: Repo, cover: Cover): Promise<Bug[]> {
	const found: Bug[] = [];
	for (const [file, lines] of cover.lines)
		found.push(...(await candidates(file, await repo.show(cover.head, file), lines)));
	return found.filter(b => !repo.ignored()(b));
}

const PER_PULL_REQUEST = 2;

/** Bugs that share a pull request sit in different places, so one cannot hide the other. */
export function group(cover: Cover, bugs: Bug[]): Variant[] {
	const variants: Variant[] = [];
	for (const bug of bugs) {
		const open = variants.find(
			v =>
				v.bugs.length < PER_PULL_REQUEST &&
				v.bugs.every(b => b.file !== bug.file || Math.abs(b.line - bug.line) > 10)
		);
		if (open) open.bugs.push(bug);
		else variants.push({ cover, bugs: [bug] });
	}
	return variants;
}

/** Spreads catalog bugs over real changes: the current one, or recent commits. */
export async function plan(
	repo: Repo,
	current: Cover | null,
	n: number,
	seed: number
): Promise<Variant[]> {
	if (current) return group(current, pick(await catalogFor(repo, current), n, seed));
	const variants: Variant[] = [];
	const used = new Set<string>();
	for (const cover of await repo.recentCommits(20)) {
		const left = n - used.size;
		if (left <= 0) break;
		const fresh = (await catalogFor(repo, cover)).filter(b => !used.has(b.operator));
		const bugs = pick(fresh, Math.min(left, PER_PULL_REQUEST), seed);
		for (const bug of bugs) used.add(bug.operator);
		if (bugs.length) variants.push(...group(cover, bugs));
	}
	return variants;
}

/** Puts given bugs into the changes that contain the code they break. */
export async function place(repo: Repo, current: Cover | null, bugs: Bug[]) {
	const covers = current ? [current] : await repo.recentCommits(40);
	const homes = new Map<Cover, Bug[]>();
	const homeless: Bug[] = [];
	for (const bug of bugs) {
		const patch = bug.patches[0]!;
		let home: Cover | undefined;
		for (const cover of covers) {
			const lines = cover.lines.get(patch.file);
			if (!lines || bug.patches.length > 1) continue;
			const source = await repo.show(cover.head, patch.file);
			if (applyPatch(source, patch) === null) continue;
			const first = source.slice(0, source.indexOf(patch.find)).split('\n').length;
			const span = patch.find.split('\n').map((_, i) => first + i);
			if (span.some(l => lines.has(l))) {
				home = cover;
				break;
			}
		}
		if (home) homes.set(home, [...(homes.get(home) ?? []), bug]);
		else homeless.push(bug);
	}
	return { variants: [...homes].flatMap(([cover, list]) => group(cover, list)), homeless };
}

/** A fresh repository with `main` and one commit on top, and no trace of where it came from. */
export async function pullRequest(repo: Repo, { cover, bugs }: Variant): Promise<string> {
	const dir = join(tempDir('work-'), basename(repo.root));
	mkdirSync(dir);
	const date = '2026-01-15T12:00:00Z';
	const git = async (...args: string[]) => {
		const r = await run(
			[
				'git',
				'-c',
				'commit.gpgsign=false',
				'-c',
				'core.hooksPath=/dev/null',
				'-c',
				'user.name=dev',
				'-c',
				'user.email=dev@localhost',
				...args
			],
			{ cwd: dir, env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }
		);
		if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr}`);
	};
	await git('init', '-q', '-b', 'main');
	await repo.checkout(cover.base, dir);
	await git('add', '-A', '-f');
	await git('commit', '-q', '--allow-empty', '-m', 'Initial import');
	await git('checkout', '-q', '-b', 'change');
	for (const name of readdirSync(dir))
		if (name !== '.git') rmSync(join(dir, name), { recursive: true });
	await repo.checkout(cover.head, dir);
	for (const { patches } of bugs)
		for (const patch of patches) {
			const path = join(dir, patch.file);
			const next = applyPatch(readFileSync(path, 'utf8'), patch);
			if (next === null) throw new Error(`could not plant a bug in ${patch.file}`);
			writeFileSync(path, next);
		}
	await git('add', '-A', '-f');
	const names = [...cover.lines.keys()].map(f => basename(f));
	const fromHistory = cover.head !== repo.snapshot;
	const message = fromHistory ? cover.title : `Update ${names.slice(0, 3).join(', ')}`;
	await git('commit', '-q', '--allow-empty', '-m', message);
	return dir;
}

/** Number of reviews each reviewer will do. */
export const reviewCount = (variants: Variant[]): number =>
	variants.length + new Set(variants.map(v => v.cover)).size;

export async function runReviews(
	repo: Repo,
	variants: Variant[],
	reviewers: Reviewer[],
	judge: Ask,
	onProgress: (text: string) => void = () => {}
): Promise<{ results: BugResult[]; summaries: ReviewerSummary[] }> {
	const covers = [...new Set(variants.map(v => v.cover))];
	const jobs = [...variants, ...covers.map((cover): Variant => ({ cover, bugs: [] }))].flatMap(
		variant => reviewers.map(reviewer => ({ variant, reviewer }))
	);
	const grades = new Map<string, Grade>();
	const texts = new Map<string, string>();
	const models = new Map<Reviewer, Set<string>>(reviewers.map(r => [r, new Set()]));
	const key = (r: Reviewer, v: Variant) =>
		`${reviewers.indexOf(r)}:${v.bugs.length ? variants.indexOf(v) : `clean${covers.indexOf(v.cover)}`}`;
	const costs = new Map<Reviewer, number | null>();
	const spend = (r: Reviewer, usd: number | null) => {
		if (usd !== null) costs.set(r, (costs.get(r) ?? 0) + usd);
	};
	let done = 0;
	onProgress(`reviewing (0/${jobs.length})`);
	await pool(jobs, [1, 2, 3], async ({ variant, reviewer }) => {
		const dir = await pullRequest(repo, variant);
		const answer = await reviewer.review(dir);
		spend(reviewer, answer.costUsd);
		for (const m of answer.models ?? []) models.get(reviewer)!.add(m);
		const clean = !variant.bugs.length;
		// The clean twin is graded against every bug of its cover: what shows up there is not a catch.
		const bugs = clean
			? variants.filter(v => v.cover === variant.cover).flatMap(v => v.bugs)
			: variant.bugs;
		const result: Grade = answer.error
			? { caught: new Map(), findings: 0, costUsd: 0, error: answer.error }
			: await grade(judge, answer.text, bugs, clean);
		grades.set(key(reviewer, variant), result);
		texts.set(key(reviewer, variant), answer.text.trim());
		rmSync(join(dir, '..'), { recursive: true, force: true });
		onProgress(`reviewing (${++done}/${jobs.length})`);
	});

	const results = variants.flatMap(variant =>
		variant.bugs.map((bug): BugResult => {
			const verdicts = reviewers.map((reviewer): GuardResult => {
				const planted = grades.get(key(reviewer, variant))!;
				const clean = grades.get(key(reviewer, { cover: variant.cover, bugs: [] }))!;
				if (planted.error || clean.error) return { guard: reviewer.name, verdict: 'not-run' };
				const quote = planted.caught.get(bug.id);
				const review = texts.get(key(reviewer, variant));
				if (!quote) return { guard: reviewer.name, verdict: 'missed', review };
				if (clean.caught.has(bug.id))
					return {
						guard: reviewer.name,
						verdict: 'missed',
						evidence: 'says the same about the code without the bug',
						review
					};
				return { guard: reviewer.name, verdict: 'caught', evidence: quote, review };
			});
			return { bug, results: verdicts };
		})
	);
	const summaries = reviewers.map((reviewer, i): ReviewerSummary => {
		const own = results.map(r => r.results[i]!);
		const all = [...grades].filter(([k]) => k.startsWith(`${i}:`)).map(([k, g]) => ({ k, g }));
		const clean = all.filter(x => x.k.includes('clean') && !x.g.error);
		return {
			name: reviewer.name,
			version: reviewer.version,
			models: [...models.get(reviewer)!].sort(),
			caught: own.filter(r => r.verdict === 'caught').length,
			planted: own.filter(r => r.verdict !== 'not-run').length,
			cleanFindings: clean.reduce((n, x) => n + x.g.findings, 0),
			cleanReviews: clean.length,
			costUsd: costs.get(reviewer) ?? null,
			errors: [...new Set(all.map(x => x.g.error).filter(e => e !== undefined))]
		};
	});
	return { results, summaries };
}
