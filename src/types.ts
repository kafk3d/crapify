export type Lang = 'typescript' | 'tsx' | 'javascript' | 'python';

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

export class UserError extends Error {}
