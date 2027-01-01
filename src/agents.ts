import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run, tempDir } from './proc.ts';
import { UserError } from './types.ts';

export interface Answer {
	text: string;
	costUsd: number | null;
	/** Models that took part, when the agent says so. */
	models?: string[];
	error?: string;
}

/** An agent CLI, written as `claude`, `codex` or `claude:model`. */
export interface Agent {
	name: string;
	tool: 'claude' | 'codex';
	model?: string;
}

export function parseAgent(spec: string): Agent {
	const [tool, ...model] = spec.trim().split(':');
	if (tool !== 'claude' && tool !== 'codex')
		throw new UserError(
			`Unknown agent "${tool}". Built in: claude, codex. Run any other reviewer with --reviewer-cmd.`
		);
	return { name: spec.trim(), tool, model: model.join(':') || undefined };
}

export async function versionOf(tool: string): Promise<string | null> {
	const r = await run([tool, '--version'], { cwd: process.cwd(), timeout: 15_000 });
	return r.code === 0 ? r.stdout.trim().split('\n')[0]! : null;
}

export async function installedAgents(): Promise<('claude' | 'codex')[]> {
	const found = await Promise.all(
		(['claude', 'codex'] as const).map(async t => ((await versionOf(t)) ? t : null))
	);
	return found.filter(t => t !== null);
}

/** The agent must not learn that it is being tested. */
export function plainEnv(): NodeJS.ProcessEnv {
	const env = { ...process.env };
	for (const key of Object.keys(env))
		if (/crapify/i.test(key) || /^(GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|CLAUDECODE)$/.test(key))
			delete env[key];
	return env;
}

const LIMIT = 15 * 60_000;
const firstLine = (text: string) => text.trim().split('\n').slice(-3).join(' ').slice(0, 300);

const REVIEW_PROMPT =
	'Review the changes on this branch against the `main` branch (`git diff main...HEAD`). ' +
	'Report the problems you find. For each one give the file, the line and what goes wrong.';

const READ_ONLY =
	'Read,Grep,Glob,Bash(git diff:*),Bash(git log:*),Bash(git show:*),Bash(git status:*)';

function claudeArgs(agent: Agent, extra: string[]): string[] {
	return [
		'claude',
		'-p',
		'--output-format',
		'json',
		'--no-session-persistence',
		'--strict-mcp-config',
		...(agent.model ? ['--model', agent.model] : []),
		...extra
	];
}

interface ClaudeOutput {
	type?: string;
	result?: string;
	structured_output?: unknown;
	total_cost_usd?: number;
	modelUsage?: Record<string, unknown>;
	is_error?: boolean;
}

async function claude(
	args: string[],
	cwd: string,
	input: string
): Promise<Answer & { data?: unknown }> {
	const r = await run(args, { cwd, input, env: plainEnv(), timeout: LIMIT });
	try {
		// One object, or with verbose output a list of events that ends in the result.
		const parsed = JSON.parse(r.stdout) as ClaudeOutput | ClaudeOutput[];
		const out = Array.isArray(parsed) ? parsed.findLast(e => e.type === 'result') : parsed;
		const text = out?.result ?? '';
		// Silence is not a verdict: a reviewer that said nothing was not tested.
		const silent = !text.trim() && out?.structured_output === undefined;
		const error =
			!out || out.is_error || r.code !== 0 || silent
				? firstLine(text || r.stderr) || 'claude gave no answer'
				: undefined;
		return {
			text,
			data: out?.structured_output,
			costUsd: out?.total_cost_usd ?? null,
			models: Object.keys(out?.modelUsage ?? {}),
			error
		};
	} catch {
		return {
			text: '',
			costUsd: null,
			error: r.timedOut ? 'timed out' : firstLine(r.stderr || r.stdout)
		};
	}
}

/** Reviews the pull request in `dir`, where `main` is the base and the change is checked out. */
export async function review(
	agent: Agent,
	dir: string,
	options: { vanilla?: boolean; prompt?: string }
): Promise<Answer> {
	if (agent.tool === 'claude')
		return claude(
			claudeArgs(agent, [
				'--permission-mode',
				'dontAsk',
				'--allowedTools',
				READ_ONLY,
				'--disallowedTools',
				'Edit,Write,NotebookEdit',
				...(options.vanilla ? ['--safe-mode'] : [])
			]),
			dir,
			options.prompt ?? REVIEW_PROMPT
		);
	const out = join(tempDir('out-'), 'review.md');
	const args = ['-c', 'sandbox_mode="read-only"', '--ephemeral', '-o', out];
	if (agent.model) args.push('-m', agent.model);
	if (options.vanilla) args.push('--ignore-user-config');
	const target = options.prompt ? [options.prompt] : ['--base', 'main'];
	const r = await run(['codex', 'exec', 'review', ...args, ...target], {
		cwd: dir,
		env: plainEnv(),
		timeout: LIMIT
	});
	return fromFile(out, r);
}

function fromFile(
	path: string,
	r: { code: number | null; stderr: string; timedOut: boolean }
): Answer {
	let text = '';
	try {
		text = readFileSync(path, 'utf8');
	} catch {
		// Reported below.
	}
	if (r.code === 0 && text.trim()) return { text, costUsd: null };
	return {
		text,
		costUsd: null,
		error: r.timedOut ? 'timed out' : firstLine(r.stderr) || 'no output'
	};
}

export async function reviewWithCommand(command: string, dir: string): Promise<Answer> {
	const r = await run(command, {
		cwd: dir,
		env: { ...plainEnv(), BASE_REF: 'main' },
		timeout: LIMIT
	});
	// Many reviewers exit non-zero when they have findings, so only silence counts as failure.
	const failed = r.timedOut || (r.code !== 0 && !r.stdout.trim());
	return {
		text: r.stdout,
		costUsd: null,
		error: failed ? firstLine(r.stderr) || 'no output' : undefined
	};
}

/** Asks for JSON that follows a schema. `dir` is what the agent may read; none means no tools. */
export async function ask<T>(
	agent: Agent,
	prompt: string,
	schema: object,
	dir?: string
): Promise<{ data?: T; costUsd: number | null; error?: string }> {
	const empty = tempDir('ask-');
	if (agent.tool === 'claude') {
		const tools = dir
			? [
					'--permission-mode',
					'dontAsk',
					'--allowedTools',
					'Read,Grep,Glob',
					'--tools',
					'Read,Grep,Glob'
				]
			: ['--tools', ''];
		const answer = await claude(
			claudeArgs(agent, ['--safe-mode', ...tools, '--json-schema', JSON.stringify(schema)]),
			dir ?? empty,
			prompt
		);
		return { costUsd: answer.costUsd, ...parseData<T>(answer.data ?? answer.text, answer.error) };
	}
	mkdirSync(empty, { recursive: true });
	writeFileSync(join(empty, 'schema.json'), JSON.stringify(schema));
	const out = join(empty, 'answer.json');
	const args = [
		'codex',
		'exec',
		'-s',
		'read-only',
		'--ephemeral',
		'--skip-git-repo-check',
		'--ignore-user-config'
	];
	if (agent.model) args.push('-m', agent.model);
	const r = await run([...args, '--output-schema', join(empty, 'schema.json'), '-o', out, '-'], {
		cwd: dir ?? empty,
		input: prompt,
		env: plainEnv(),
		timeout: LIMIT
	});
	const answer = fromFile(out, r);
	return { costUsd: null, ...parseData<T>(answer.text, answer.error) };
}

function parseData<T>(value: unknown, error?: string): { data?: T; error?: string } {
	if (error) return { error };
	if (typeof value !== 'string') return { data: value as T };
	try {
		return { data: JSON.parse(value.slice(value.indexOf('{'), value.lastIndexOf('}') + 1)) as T };
	} catch {
		return { error: 'answer was not valid JSON' };
	}
}
