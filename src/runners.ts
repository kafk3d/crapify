import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type GodotSuite, projectOf } from './godot.ts';
import { langOf } from './parse.ts';
import type { Testbed } from './testbed.ts';

export interface TestCommand {
	label: string;
	/** Tests for one file, or the whole suite when the runner cannot narrow it down. */
	command: string;
	/** The same for all files of the run. Green here means green for each of them. */
	baseline: string;
	cwd: string;
	/** Runs only these tests, named the way the runner names them, when it can do that. */
	only?: (tests: string[]) => string;
	/** Every test, when `command` leaves out those that do not import the file. */
	whole?: string;
	/** Each Godot test notes where it gets to, so those that do not get to a bug need no run. */
	suite?: GodotSuite;
	/** Gives tests that were red in the marked copy a second try without marks. */
	again?: string;
}

const quote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

/** Folders from the file's own up to the repository root, nearest first. */
function parents(file: string): string[] {
	const dirs: string[] = [];
	for (let dir = dirname(file); dir !== '.'; dir = dirname(dir)) dirs.push(dir);
	return [...dirs, ''];
}

const suite = (label: string, command: string, cwd: string): TestCommand => ({
	label,
	command,
	baseline: command,
	cwd
});

/** Ways to test one file, fastest first. The first one that notices a crash in it is used. */
export function testCommands(
	bed: Testbed,
	file: string,
	files: string[],
	custom?: string,
	scope = '',
	godot?: Map<string, GodotSuite | null>
): TestCommand[] {
	if (custom) {
		const command = custom.replaceAll('{file}', quote(join(bed.dir, file)));
		return [suite(custom, command, scope)];
	}
	if (langOf(file) === 'gdscript') {
		const project = projectOf(bed.dir, dirname(file));
		const suite = project !== null && godot?.get(project);
		return suite ? [suite.testCommand(project)] : [];
	}
	return langOf(file) === 'python' ? pythonCommands(bed, file) : nodeCommands(bed, file, files);
}

const manifestDir = (bed: Testbed, file: string): string | undefined =>
	parents(file).find(dir => existsSync(join(bed.dir, dir, 'package.json')));

interface Manifest {
	scripts?: Record<string, string>;
	dependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
}

function nodeCommands(bed: Testbed, file: string, files: string[]): TestCommand[] {
	let cwd = manifestDir(bed, file);
	// A nested package.json without tests of its own belongs to a suite further up.
	for (; cwd !== undefined; cwd = cwd ? manifestDir(bed, cwd) : undefined) {
		const found = commandsIn(bed, cwd, file, files);
		if (found.length) return found;
	}
	return [];
}

function commandsIn(bed: Testbed, cwd: string, file: string, files: string[]): TestCommand[] {
	const manifest: Manifest = JSON.parse(readFileSync(join(bed.dir, cwd, 'package.json'), 'utf8'));
	const scripts = manifest.scripts ?? {};
	const script = scripts['test'] ?? '';
	const commands: TestCommand[] = [];
	const uses = (tool: string) =>
		[manifest.dependencies, manifest.devDependencies].some(d => d && tool in d) ||
		new RegExp(`\\b${tool}\\b`).test(script);
	const flags = (tool: string) =>
		(new RegExp(`^${tool}\\b([^&|;]*)$`).exec(script)?.[1] ?? '')
			.replace(/(^|\s)(run|watch|--run|--watch(All)?|--coverage)(?=\s|$)/g, ' ')
			.trim();
	const related = (
		label: string,
		build: (targets: string) => string,
		only: (tests: string) => string,
		whole: string
	) => {
		const own = files.filter(
			f => !/^(python|gdscript)$/.test(langOf(f) ?? '') && (cwd === '' || f.startsWith(`${cwd}/`))
		);
		const targets = (list: string[]) => list.map(f => quote(join(bed.dir, f))).join(' ');
		commands.push({
			label,
			command: build(targets([file])),
			baseline: build(targets(own)),
			cwd,
			only: tests => only(tests.map(quote).join(' ')),
			whole
		});
	};
	if (uses('vitest'))
		related(
			'vitest',
			t =>
				`npx --no-install vitest related ${t} --run --bail=1 --passWithNoTests ${flags('vitest')} --coverage.enabled=false`,
			t =>
				`npx --no-install vitest run ${t} --bail=1 --passWithNoTests ${flags('vitest')} --coverage.enabled=false`,
			`npx --no-install vitest run --bail=1 --passWithNoTests ${flags('vitest')} --coverage.enabled=false`
		);
	else if (uses('jest'))
		related(
			'jest',
			t =>
				`npx --no-install jest --findRelatedTests ${t} --bail --passWithNoTests --watchman=false ${flags('jest')} --coverage=false`,
			t =>
				`npx --no-install jest --bail --passWithNoTests --watchman=false ${flags('jest')} --coverage=false --runTestsByPath ${t}`,
			`npx --no-install jest --bail --passWithNoTests --watchman=false ${flags('jest')} --coverage=false`
		);
	// `npm test` often type-checks and lints as well; a script that only runs tests is quicker.
	else if (!/^[^&|;]*$/.test(script))
		for (const [name, text] of Object.entries(scripts))
			if (
				/^(test|unit)/.test(name) &&
				name !== 'test' &&
				/^[^&|;]*(--test\b|\b(mocha|ava|tap|bun test)\b)[^&|;]*$/.test(text)
			)
				commands.push(suite(`npm run ${name}`, `npm run --silent ${name}`, cwd));
	if (script && !/no test specified/.test(script))
		commands.push(suite('npm test', 'npm test --silent', cwd));
	return commands;
}

function pythonCommands(bed: Testbed, file: string): TestCommand[] {
	const config = ['pyproject.toml', 'pytest.ini', 'setup.cfg', 'tox.ini', 'setup.py'];
	const cwd = parents(file).find(d => config.some(c => existsSync(join(bed.dir, d, c)))) ?? '';
	const python = quote(bed.python);
	const pytest = `${python} -m pytest -x -q -p no:cacheprovider`;
	// A command line has a limit, so many tests are named by their files.
	const short = (tests: string[]) =>
		(tests.length > 100 ? [...new Set(tests.map(t => t.split('::')[0]!))] : tests)
			.map(quote)
			.join(' ');
	return [
		{ ...suite('pytest', pytest, cwd), only: tests => `${pytest} ${short(tests)}` },
		suite('unittest', `${python} -m unittest discover -f`, cwd)
	];
}
