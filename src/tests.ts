import { availableParallelism } from 'node:os';
import type { Node } from 'web-tree-sitter';
import { langOf, parse } from './parse.ts';
import { pool, type RunResult } from './proc.ts';
import type { Repo } from './repo.ts';
import { testCommands, type TestCommand } from './runners.ts';
import { tail, Testbed } from './testbed.ts';
import { UserError, type Bug, type BugResult, type GuardResult } from './types.ts';

export interface TestOptions {
	test?: string;
	guards?: string[];
	copy?: string[];
	setup?: string;
	jobs?: number;
	budgetMs: number;
	onProgress?: (text: string) => void;
}

/** Code that crashes on load, to learn whether the tests run this copy of the file at all. */
const crash = (file: string): string =>
	langOf(file) === 'python' ? 'raise RuntimeError("canary")\n' : 'throw new Error("canary");\n';

/** Finds a working test command for each file, running no command twice on clean code. */
class Suites {
	private readonly clean = new Map<string, Promise<RunResult>>();
	private readonly chosen = new Map<string, Promise<TestCommand | null>>();
	private readonly files: string[];
	private readonly options: TestOptions;
	private readonly scope: string;
	/** Slowest clean run so far, which sets the time limits. */
	slowest = 0;

	constructor(files: string[], options: TestOptions, scope: string) {
		this.files = files;
		this.options = options;
		this.scope = scope;
	}

	commands(bed: Testbed, file: string): TestCommand[] {
		return testCommands(bed, file, this.files, this.options.test, this.scope);
	}

	baseline(bed: Testbed, command: TestCommand): Promise<RunResult> {
		const { baseline, cwd } = command;
		const key = this.key(bed, command);
		let result = this.clean.get(key);
		if (!result) {
			result = bed.run(baseline, { cwd, timeout: 900_000 }).then(r => {
				this.slowest = Math.max(this.slowest, r.ms);
				return r;
			});
			this.clean.set(key, result);
		}
		return result;
	}

	/** Runs a command in all copies at once. When all pass, that is its clean run as well. */
	async together(beds: Testbed[], file: string): Promise<TestCommand | null> {
		const [command] = this.commands(beds[0]!, file);
		if (!command) return null;
		const runs = await Promise.all(
			beds.map(bed => {
				const { baseline, cwd } = this.commands(bed, file)[0]!;
				return bed.run(baseline, { cwd, timeout: 900_000 });
			})
		);
		if (runs.some(r => r.code !== 0)) return null;
		this.slowest = Math.max(this.slowest, ...runs.map(r => r.ms));
		this.clean.set(this.key(beds[0]!, command), Promise.resolve(runs[0]!));
		return command;
	}

	// Commands name files by full path, which differs between copies.
	private key(bed: Testbed, { baseline, cwd }: TestCommand): string {
		return `${cwd}\0${baseline.replaceAll(bed.dir, '')}`;
	}

	get limit(): number {
		return this.slowest * 4 + 15_000;
	}

	/** The first command that turns red when the file crashes, or null when none does. */
	commandFor(bed: Testbed, file: string): Promise<TestCommand | null> {
		let result = this.chosen.get(file);
		if (!result) {
			result = this.choose(bed, file);
			this.chosen.set(file, result);
		}
		return result;
	}

	/** The command to try a bug with before it is known whether the tests load the file. */
	async firstGreen(bed: Testbed, file: string): Promise<TestCommand | undefined> {
		for (const command of this.commands(bed, file))
			if ((await this.baseline(bed, command)).code === 0) return command;
		return undefined;
	}

	private async choose(bed: Testbed, file: string): Promise<TestCommand | null> {
		for (const command of this.commands(bed, file)) {
			if ((await this.baseline(bed, command)).code !== 0) continue;
			const canary = await bed.with(new Map([[file, crash(file) + bed.read(file)]]), () =>
				bed.run(command.command, { cwd: command.cwd, timeout: this.limit })
			);
			if (canary.code !== 0) return command;
		}
		return null;
	}
}

/** Puts a crash right before the broken line: do the tests get there? */
async function probe(bed: Testbed, bug: Bug): Promise<Map<string, string> | null> {
	const source = bed.read(bug.file);
	const lang = langOf(bug.file)!;
	const tree = await parse(source, lang);
	const lines = source.split('\n');
	const row = bug.line - 1;
	const column = Math.max(0, (lines[row] ?? '').search(/\S/));
	let node: Node | null = tree.rootNode.descendantForPosition({ row, column });
	const isBlock = (n: Node | null) => n?.type === 'statement_block' || n?.type === 'block';
	while (node && !isBlock(node.parent)) node = node.parent;
	const at = node?.startIndex;
	tree.delete();
	if (at === undefined) return null;
	const text = lang === 'python' ? 'raise RuntimeError("probe"); ' : 'throw new Error("probe"); ';
	// `raise X; if y:` is not valid Python, so a compound statement gets its own line.
	const indent = source.slice(source.lastIndexOf('\n', at - 1) + 1, at);
	const insert = lang === 'python' ? `raise RuntimeError("probe")\n${indent}` : text;
	if (lang === 'python' && indent.trim()) return null;
	return new Map([[bug.file, source.slice(0, at) + insert + source.slice(at)]]);
}

function evidence(output: string): string | undefined {
	const line = output
		.split('\n')
		.map(l => l.trim())
		.find(l => /^(FAIL|FAILED|×|✗|✖|●|not ok|E\s{2,}|AssertionError|ERROR)\b|^[×✗✖●]/.test(l));
	return line?.slice(0, 160);
}

const explain = (label: string, r: RunResult): string =>
	/npx canceled due to missing packages|No module named pytest/.test(r.stderr)
		? `${label} is not installed here. Install the project's dependencies, or pass --test.`
		: `${label} fails in the copy before any bug is planted:\n${tail(r)}\nIf it passes in your repo, the tests may need a file that git ignores. Bring it along with --copy <path>, or make it with --setup "<command>".`;

export async function runTests(repo: Repo, bugs: Bug[], options: TestOptions) {
	const notes: string[] = [];
	const say = options.onProgress ?? (() => {});
	const cores = Math.min(4, availableParallelism() >> 1);
	const jobs = Math.max(1, Math.min(options.jobs ?? cores, bugs.length));
	say('copying the project');
	let beds = await Promise.all(Array.from({ length: jobs }, () => Testbed.create(repo, options)));
	const first = beds[0]!;

	say('running the tests without bugs');
	const files = [...new Set(bugs.map(b => b.file))];
	const suites = new Suites(files, options, repo.scope);
	const broken = new Map<string, string>();
	const shared = beds.length > 1 ? await suites.together(beds, files[0]!) : null;
	let usual: TestCommand | undefined;
	for (const file of files) {
		let problem = 'Found no way to run tests. Pass one with --test.';
		let green = false;
		for (const [i, command] of suites.commands(first, file).entries()) {
			const r = await suites.baseline(first, command);
			green = r.code === 0;
			if (green) {
				usual ??= command;
				break;
			}
			if (i === 0) problem = explain(command.label, r);
		}
		if (!green) broken.set(file, problem);
	}
	if (!usual) throw new UserError([...broken.values()][0]!);
	if (broken.size) notes.push(`Skipped ${broken.size} files. ${[...broken.values()][0]}`);

	if (beds.length > 1 && usual.label !== shared?.label) {
		// Suites that share a port or a database fail only side by side, which would look like a catch.
		const runs = await Promise.all(
			beds.map(bed => {
				const same = suites.commands(
					bed,
					files.find(f => !broken.has(f))!
				);
				const command = same.find(c => c.label === usual.label)!;
				return bed.run(command.baseline, { cwd: command.cwd, timeout: suites.limit });
			})
		);
		if (runs.every(r => r.code === 0))
			suites.slowest = Math.max(suites.slowest, ...runs.map(r => r.ms));
		else {
			beds = [first];
			notes.push('Tests do not pass when run side by side, so bugs were tried one at a time.');
		}
	}

	const guards: { command: string; limit: number }[] = [];
	for (const command of options.guards ?? []) {
		say(`running ${command} without bugs`);
		const clean = await first.run(command, { cwd: repo.scope, timeout: 900_000 });
		if (clean.code !== 0) throw new UserError(explain(command, clean));
		guards.push({ command, limit: clean.ms * 4 + 15_000 });
	}

	const results = new Map<string, GuardResult[]>();
	const deadline = performance.now() + options.budgetMs;
	let done = 0;
	let late = 0;
	await pool(bugs, beds, async (bug, bed) => {
		const out: GuardResult[] = [];
		results.set(bug.id, out);
		const planted = bed.patched(bug.patches);
		const overdue = performance.now() > deadline;
		if (overdue) late++;
		if (overdue || broken.has(bug.file) || !planted) {
			out.push({ guard: 'tests', verdict: 'not-run' });
			return;
		}
		const attempt = async (guard: string, text: string, cwd: string, timeout: number) => {
			const r = await bed.with(planted, () => bed.run(text, { cwd, timeout }));
			const verdict = r.timedOut ? 'timeout' : r.code === 0 ? 'missed' : 'caught';
			const result: GuardResult = { guard, verdict };
			if (verdict === 'caught') result.evidence = evidence(`${r.stdout}\n${r.stderr}`);
			return result;
		};
		const tryTests = ({ command, cwd }: TestCommand) =>
			attempt('tests', command, cwd, suites.limit);
		const firstCommand = (await suites.firstGreen(bed, bug.file))!;
		let result = await tryTests(firstCommand);
		if (result.verdict === 'missed') {
			// Only a bug that slipped through raises the question whether the tests load the file.
			const chosen = await suites.commandFor(bed, bug.file);
			// Chosen on another copy, perhaps, so take this copy's version of the same command.
			const command = suites.commands(bed, bug.file).find(c => c.label === chosen?.label);
			if (!command) result = { guard: 'tests', verdict: 'not-exercised' };
			else if (command.label !== firstCommand.label) result = await tryTests(command);
			const probed = command && result.verdict === 'missed' ? await probe(bed, bug) : null;
			if (probed) {
				const { command: text, cwd } = command!;
				const r = await bed.with(probed, () => bed.run(text, { cwd, timeout: suites.limit }));
				result.reached = r.code !== 0;
			}
		}
		out.push(result);
		for (const { command, limit } of guards)
			out.push(await attempt(command, command, repo.scope, limit));
		say(`planting bugs (${++done}/${bugs.length})`);
	});
	if (late)
		notes.push(
			`${late} bugs were not tried within ${options.budgetMs / 1000} seconds. Allow more with --budget.`
		);
	return {
		results: bugs.map((bug): BugResult => ({ bug, results: results.get(bug.id)! })),
		notes
	};
}
