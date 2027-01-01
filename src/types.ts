export type Lang = 'typescript' | 'tsx' | 'javascript' | 'python' | 'gdscript';

export type Source = 'catalog' | 'history' | 'devious';

/** `find` occurs exactly once in `file`, so a patch survives line shifts elsewhere. */
export interface Patch {
	file: string;
	find: string;
	replace: string;
}

export interface Bug {
	id: string;
	source: Source;
	operator: string;
	title: string;
	/** How this breaks for a real user. */
	why: string;
	file: string;
	line: number;
	symbol: string;
	patches: Patch[];
	diff: string;
}

export interface Cover {
	title: string;
	base: string;
	head: string;
	/** Lines of each source file that the change touched, 1-based. */
	lines: Map<string, Set<number>>;
}

export type Verdict = 'caught' | 'missed' | 'timeout' | 'not-exercised' | 'not-run';

export interface GuardResult {
	guard: string;
	verdict: Verdict;
	/** For a missed bug: does any test execute the broken line at all? */
	reached?: boolean;
	evidence?: string;
	/** All that an AI reviewer wrote about the change with this bug in it. */
	review?: string;
}

export interface BugResult {
	bug: Bug;
	results: GuardResult[];
}

export interface ReviewerSummary {
	name: string;
	version: string;
	/** Models the reviewer reported using. Empty when it does not say. */
	models: string[];
	caught: number;
	planted: number;
	cleanFindings: number;
	cleanReviews: number;
	costUsd: number | null;
	errors: string[];
}

export interface Report {
	schema: 1;
	command: 'tests' | 'review';
	version: string;
	createdAt: string;
	repo: string;
	seed: number;
	cover: string[];
	bugs: BugResult[];
	reviewers: ReviewerSummary[];
	notes: string[];
}

export type FixStatus = 'fixed' | 'covered' | 'harmless' | 'failed';

export interface Fix {
	bug: Bug;
	/** `covered`: a test catches it by now, often one written for another bug of the same run. */
	status: FixStatus;
	/** The test file with the new test. */
	file?: string;
	reason?: string;
	/** Why the author thinks that the current behaviour may itself be wrong. */
	doubt?: string;
}

export interface FixReport {
	schema: 1;
	command: 'fix';
	version: string;
	createdAt: string;
	repo: string;
	author: string;
	fixes: Fix[];
	/** All new tests as one patch, or '' when there are none. */
	patch: string;
	patchFile: string | null;
	applied: boolean;
}

export class UserError extends Error {}

/** There is no code to break, which is not a failure. */
export class NothingToBreak extends UserError {}
