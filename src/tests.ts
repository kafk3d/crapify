import { availableParallelism } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { compiling, GodotSuite, Graph, projectOf } from './godot.ts';
import { langOf } from './parse.ts';
import { pool, type RunResult } from './proc.ts';
import type { Repo } from './repo.ts';
import { testCommands, type TestCommand } from './runners.ts';
import { insertBefore, Scout } from './scout.ts';
import { tail, Testbed } from './testbed.ts';
import { UserError, type Bug, type BugResult, type GuardResult } from './types.ts';

export interface TestOptions {
	test?: string;
	guards?: string[];
	copy?: string[];
	setup?: string;
	jobs?: number;
	/** How many bugs to try, when more are given to make up for those that do not compile. */
	limit?: number;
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
	private readonly scout: Scout;
	/** Which tests get to which bug, by clean run. */
	private readonly visits = new Map<string, Map<string, Set<string>>>();
	private readonly fair = new Map<string, Promise<boolean>>();
	private readonly godot: Map<string, GodotSuite | null>;
	/** Slowest clean run so far, which sets the time limits. */
	slowest = 0;

	constructor(
		files: string[],
		options: TestOptions,
		scope: string,
		scout: Scout,
		godot: Map<string, GodotSuite | null>
	) {
		this.godot = godot;
		this.files = files;
		this.options = options;
		this.scope = scope;
		this.scout = scout;
	}

	commands(bed: Testbed, file: string): TestCommand[] {
		return testCommands(bed, file, this.files, this.options.test, this.scope, this.godot);
	}

	baseline(bed: Testbed, command: TestCommand): Promise<RunResult> {
		const { baseline, cwd } = command;
		const key = this.key(bed, command);
		let result = this.clean.get(key);
		if (!result) {
			result = this.observe(bed, command).then(async seen => {
				// Marks change the source, and some tests look at that. Without them it has to be green.
				const r = seen ?? (await bed.run(baseline, { cwd, timeout: 900_000 }));
				this.slowest = Math.max(this.slowest, r.ms);
				return r;
			});
			this.clean.set(key, result);
		}
		return result;
	}

	/** A clean run that also learns which tests get to which bug. Null when it is not green. */
	private async observe(bed: Testbed, command: TestCommand): Promise<RunResult | null> {
		const { baseline, cwd } = command;
		if (!this.scout.files.size) return null;
		const r = await bed.with(this.scout.files, () => bed.run(baseline, { cwd, timeout: 900_000 }));
		const seen = this.scout.take(bed, cwd);
		if (r.code !== 0 && !command.suite) return null;
		if (command.again && Object.keys(command.suite!.state.red).length)
			r.code = (await bed.run(command.again, { cwd, timeout: 900_000 })).code;
		this.visits.set(this.key(bed, command), seen);
		return r;
	}

	isMarked(bug: Bug): boolean {
		return this.scout.marked.has(bug.id);
	}

	/** Tests known to get to the bug. Undefined when none was seen there, which proves nothing. */
	visitors(bed: Testbed, command: TestCommand, bug: Bug): string[] | undefined {
		const seen = this.visits.get(this.key(bed, command))?.get(bug.id);
		return seen && [...seen].filter(Boolean);
	}

	/** Do these tests pass on clean code when they run without the others? */
	passAlone(bed: Testbed, text: string, cwd: string): Promise<boolean> {
		const key = `${cwd}\0${text}`;
		let result = this.fair.get(key);
		if (!result) {
			result = bed.run(text, { cwd, timeout: this.limit }).then(r => r.code === 0);
			this.fair.set(key, result);
		}
		return result;
	}

	/** Runs a command in all copies at once. When all pass, that is its clean run as well. */
	async together(beds: Testbed[], file: string): Promise<TestCommand | null> {
		const [command] = this.commands(beds[0]!, file);
		if (!command || command.suite) return null;
		const runs = await Promise.all(
			beds.map((bed, i) => {
				if (i === 0) return this.observe(bed, command);
				const { baseline, cwd } = this.commands(bed, file)[0]!;
				return bed.run(baseline, { cwd, timeout: 900_000 });
			})
		);
		if (!runs.every(r => r?.code === 0)) return null;
		this.slowest = Math.max(this.slowest, ...runs.map(r => r!.ms));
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
	const lang = langOf(bug.file)!;
	const text = lang === 'python' ? 'raise RuntimeError("probe")' : 'throw new Error("probe");';
	const source = await insertBefore(bed.read(bug.file), lang, [{ line: bug.line, text }]);
	return source === null ? null : new Map([[bug.file, source]]);
}

/** How many test files took part, as Vitest and Jest sum it up. */
const testFiles = (r: RunResult): string | undefined =>
	/^\s*Test (?:Files .*\((\d+)\)|Suites:.* (\d+) total)/m
		.exec(`${r.stdout}\n${r.stderr}`)
		?.slice(1)
		.find(Boolean);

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
	const games = new Set(bugs.filter(b => langOf(b.file) === 'gdscript').map(b => b.file));
	// A game takes more memory and processor than a unit test does.
	const cores = Math.min(games.size ? 2 : 4, availableParallelism() >> 1);
	const jobs = Math.max(1, Math.min(options.jobs ?? cores, bugs.length));
	say('copying the project');
	let beds = await Promise.all(Array.from({ length: jobs }, () => Testbed.create(repo, options)));
	const first = beds[0]!;
	if (first.missing.length)
		notes.push(
			`Not checked out, so empty in the copy: ${first.missing.join(', ')}. Get it with: git submodule update --init --recursive`
		);

	const godot = new Map<string, GodotSuite | null>();
	if (games.size) {
		const known = await repo.files(repo.snapshot);
		for (const project of new Set([...games].map(f => projectOf(first.dir, dirname(f))))) {
			if (project === null) continue;
			const mine = bugs.filter(
				b => games.has(b.file) && projectOf(first.dir, dirname(b.file)) === project
			);
			say('checking that Godot accepts the bugs');
			const good = new Set(await compiling(first, project, mine));
			bugs = bugs.filter(b => !mine.includes(b) || good.has(b));
			const inside = (f: string) => relative(project || '.', f);
			const graph = new Graph(
				join(first.dir, project),
				known.filter(f => !inside(f).startsWith('..')).map(inside)
			);
			godot.set(
				project,
				GodotSuite.create(
					graph,
					[...new Set(mine.map(b => inside(b.file)))],
					Math.round(options.budgetMs / 2)
				)
			);
		}
	}
	// Of a game there are spare bugs, as it is not known yet which ones its tests get to.
	bugs = bugs.filter((b, i) => games.has(b.file) || i < (options.limit ?? Infinity));

	say('running the tests without bugs');
	const files = [...new Set(bugs.map(b => b.file))];
	const suites = new Suites(files, options, repo.scope, await Scout.create(first, bugs), godot);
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
	if (!usual) throw new UserError([...broken.values()].slice(0, 1).concat(notes).join('\n'));
	if (broken.size)
		notes.push(
			`Skipped ${broken.size} ${broken.size === 1 ? 'file' : 'files'}. ${[...broken.values()][0]}`
		);

	if (games.size) {
		const told: Bug[] = [];
		for (const bug of bugs) {
			const command = broken.has(bug.file) ? null : await suites.firstGreen(first, bug.file);
			if (command?.suite && suites.isMarked(bug)) {
				const { green, skipped } = command.suite.state;
				const there = suites.visitors(first, command, bug) ?? [];
				// Only a test that was left out could tell, so this one would say nothing.
				if (!there.some(t => t in green) && (there.length || skipped.length)) continue;
			}
			told.push(bug);
		}
		if (!told.length)
			throw new UserError(
				[
					'No test that passes here gets to this code. Allow more time with --budget.',
					...notes
				].join('\n')
			);
		if (told.length < Math.min(bugs.length, options.limit ?? Infinity))
			notes.push(
				`Planted ${told.length} ${told.length === 1 ? 'bug' : 'bugs'} only, as the tests that were left out are the only ones that get to the other places.`
			);
		bugs = told.slice(0, options.limit);
	}

	if (beds.length > 1 && !usual.suite && usual.label !== shared?.label) {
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
	/**
	 * Runners pick tests by what they import, so a test that starts the program as a process of its
	 * own is left out. Before anything counts as missed, the whole suite gets a try.
	 */
	const confirm = async () => {
		let unsure = 0;
		const open = doubts.filter(d => results.get(d.bug.id)![0]!.verdict !== 'caught');
		for (const key of new Set(open.map(d => `${d.cwd}\0${d.whole}`))) {
			const [cwd, command] = key.split('\0') as [string, string];
			let group = open.filter(d => d.cwd === cwd && d.whole === command);
			if (performance.now() > deadline) {
				unsure += group.length;
				continue;
			}
			say('trying the missed bugs on all tests');
			let copies = beds.slice(0, group.length);
			const clean = (bed: Testbed) => bed.run(command, { cwd, timeout: 900_000 });
			let runs = await Promise.all(copies.map(clean));
			if (copies.length > 1 && runs.some(r => r.code !== 0)) {
				copies = [first];
				runs = [await clean(first)];
			}
			if (runs.some(r => r.code !== 0)) {
				unsure += group.length;
				continue;
			}
			const all = testFiles(runs[0]!);
			group = group.filter(d => !all || d.ran !== all);
			const timeout = Math.max(...runs.map(r => r.ms)) * 4 + 15_000;
			await pool(group, copies, async ({ bug }, bed) => {
				if (performance.now() > deadline) {
					unsure++;
					return;
				}
				const out = results.get(bug.id)!;
				const { result } = await attempt(bug, bed, 'tests', { command, cwd }, timeout);
				if (result.verdict !== 'missed') {
					out[0] = result;
					return;
				}
				if (out[0]!.reached) return;
				const probed = await probe(bed, bug);
				const r = probed && (await bed.with(probed, () => bed.run(command, { cwd, timeout })));
				if (r && r.code !== 0) out[0] = { ...result, reached: true };
			});
		}
		if (unsure)
			notes.push(
				`${unsure} missed bugs were tried only on the tests that import the file, not on the whole suite.`
			);
	};
	const deadline = performance.now() + options.budgetMs;
	let done = 0;
	let late = 0;
	/** Bugs that got past the tests that import the file, which says little about all others. */
	const doubts: { bug: Bug; cwd: string; whole: string; ran?: string }[] = [];
	const attempt = async (
		bug: Bug,
		bed: Testbed,
		guard: string,
		{ command, cwd }: Pick<TestCommand, 'command' | 'cwd'>,
		timeout: number
	) => {
		const r = await bed.with(bed.patched(bug.patches)!, () => bed.run(command, { cwd, timeout }));
		const verdict = r.timedOut ? 'timeout' : r.code === 0 ? 'missed' : 'caught';
		const result: GuardResult = { guard, verdict };
		if (verdict === 'caught') result.evidence = evidence(`${r.stdout}\n${r.stderr}`);
		return { result, ran: testFiles(r) };
	};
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
		const runGuards = async () => {
			for (const { command, limit } of guards)
				out.push((await attempt(bug, bed, command, { command, cwd: repo.scope }, limit)).result);
			say(`planting bugs (${++done}/${bugs.length})`);
		};
		const run = ({ command, cwd }: TestCommand) => bed.run(command, { cwd, timeout: suites.limit });
		let ran: string | undefined;
		const tryTests = async (command: Pick<TestCommand, 'command' | 'cwd'>) => {
			const tried = await attempt(bug, bed, 'tests', command, suites.limit);
			ran = tried.ran;
			return tried.result;
		};
		const firstCommand = (await suites.firstGreen(bed, bug.file))!;
		const visitors = suites.visitors(bed, firstCommand, bug);
		if (firstCommand.suite && suites.isMarked(bug)) {
			const { cwd, suite } = firstCommand;
			const { green, skipped } = suite.state;
			const there = (visitors ?? []).filter(t => t in green);
			if (there.length) {
				const text = firstCommand.only!(there);
				let tried = await tryTests({ command: text, cwd });
				if (tried.verdict !== 'missed' && !(await suites.passAlone(bed, text, cwd)))
					tried = await tryTests(firstCommand);
				out.push(tried.verdict === 'missed' ? { ...tried, reached: true } : tried);
			} else if (visitors?.length || skipped.length)
				out.push({ guard: 'tests', verdict: 'not-run' });
			else out.push({ guard: 'tests', verdict: 'missed', reached: false });
			await runGuards();
			return;
		}
		let result: GuardResult | undefined;
		if (visitors?.length && firstCommand.only) {
			// The tests that get there are the ones that can notice, and a fraction of the whole suite.
			const { cwd } = firstCommand;
			const text = firstCommand.only(visitors);
			const quick = await tryTests({ command: text, cwd });
			// Fewer tests can fail for reasons of their own, such as order or a coverage limit.
			if (quick.verdict !== 'missed' && (await suites.passAlone(bed, text, cwd))) result = quick;
		}
		// Only all of them together can say that nobody notices.
		result ??= await tryTests(firstCommand);
		if (result.verdict === 'missed') {
			if (firstCommand.whole)
				doubts.push({ bug, cwd: firstCommand.cwd, whole: firstCommand.whole, ran });
			// A visit during the clean run only counts for a command that runs those same tests.
			const loaded = visitors && firstCommand.command === firstCommand.baseline;
			const chosen = loaded ? firstCommand : await suites.commandFor(bed, bug.file);
			// Chosen on another copy, perhaps, so take this copy's version of the same command.
			const command = suites.commands(bed, bug.file).find(c => c.label === chosen?.label);
			if (!command) result = { guard: 'tests', verdict: 'not-exercised' };
			else if (command.label !== firstCommand.label) result = await tryTests(command);
			if (command && result.verdict === 'missed') {
				if (loaded || visitors?.length) result.reached = true;
				else {
					const probed = await probe(bed, bug);
					if (probed) result.reached = (await bed.with(probed, () => run(command))).code !== 0;
				}
			}
		}
		out.push(result);
		await runGuards();
	});
	await confirm();
	for (const suite of godot.values()) {
		const note = suite?.note();
		if (note) notes.push(note);
	}
	if (late)
		notes.push(
			`${late} bugs were not tried within ${options.budgetMs / 1000} seconds. Allow more with --budget.`
		);
	return {
		results: bugs.map((bug): BugResult => ({ bug, results: results.get(bug.id)! })),
		notes
	};
}
