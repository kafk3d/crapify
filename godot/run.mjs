#!/usr/bin/env node
// Runs Godot tests for crapify. Godot ends with 0 even when a script does not load, so its output counts too.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// `learn:300000` stops starting new tests after five minutes.
const [task, kind, stateFile, ...named] = process.argv.slice(2);
const [mode, time] = task.split(':');
const godot = process.env.CRAPIFY_GODOT ?? 'godot';
const state = existsSync(stateFile)
	? JSON.parse(readFileSync(stateFile, 'utf8'))
	: { green: {}, red: {}, skipped: [] };
const LIMIT = 60_000;
/** GUT and gdUnit4 write their report at the very end, so one endless suite would cost all the others. */
const SUITE = Number(process.env.CRAPIFY_PATIENCE ?? 20_000);
const LATE = 'took too long';
const BROKEN = /SCRIPT ERROR|Parse Error|Can't load script|Failed to load script/;
const base = [
	'--headless',
	'--audio-driver',
	'Dummy',
	'--path',
	resolve('.'),
	// Game time then passes as fast as the processor allows, and the same way each time.
	'--fixed-fps',
	'60'
];

function start(args, env, limit, suites = []) {
	const began = performance.now();
	const child = spawn(godot, [...base, ...args], {
		env: { ...process.env, ...env },
		stdio: ['ignore', 'pipe', 'pipe']
	});
	return new Promise(done => {
		let out = '';
		let late = false;
		let dying = false;
		const begun = [];
		let stuck = null;
		let patience;
		const stop = () => {
			// A wrapper script gets the chance to stop the Godot it started.
			child.kill('SIGTERM');
			setTimeout(() => child.kill('SIGKILL'), 3000).unref();
		};
		const add = d => {
			out = (out + d).slice(-4_000_000);
			const next = suites.filter(s => !begun.includes(s) && d.includes(s));
			if (next.length) {
				begun.push(...next);
				clearTimeout(patience);
				patience = setTimeout(() => {
					stuck = begun.at(-1);
					stop();
				}, SUITE);
			}
			// After an error a script rarely gets to its quit(), and would sit there until the time is up.
			if (!env.CRAPIFY_TEST || dying || !BROKEN.test(d)) return;
			dying = true;
			setTimeout(stop, 2000).unref();
		};
		child.stdout.setEncoding('utf8').on('data', add);
		child.stderr.setEncoding('utf8').on('data', add);
		const timer = setTimeout(() => {
			late = true;
			stop();
		}, limit);
		child.on('error', e => {
			clearTimeout(timer);
			clearTimeout(patience);
			done({ code: 127, out: String(e), late, ms: 0, begun, stuck });
		});
		child.on('close', code => {
			clearTimeout(timer);
			clearTimeout(patience);
			done({ code, out, late, ms: Math.round(performance.now() - began), begun, stuck });
		});
	});
}

/** The line that says best what went wrong. */
const evidence = r => {
	const lines = r.out.split('\n').map(l => l.trim());
	return (
		lines.find(l => BROKEN.test(l)) ??
		(r.late ? LATE : undefined) ??
		lines.find(l => /\b(FAIL(ED|S)?|BAD|WRONG)\b|^not ok/.test(l)) ??
		lines.find(l => /^(USER )?ERROR/.test(l)) ??
		`exit ${r.code}`
	).slice(0, 200);
};

/** Each test is a program of its own: a script with a main loop, or a scene. */
async function program(test, limit) {
	const args = test.endsWith('.gd') ? ['--script', test] : [test];
	const r = await start(args, { CRAPIFY_TEST: test }, limit);
	const ok = r.code === 0 && !r.late && !BROKEN.test(r.out);
	return { ok, ms: r.ms, why: ok ? '' : evidence(r) };
}

/** GUT and gdUnit4 run many suites in one go and write down how each of them went. */
async function framework(tests, limit, watch = []) {
	const dir = mkdtempSync(join(tmpdir(), 'suites-'));
	try {
		let args;
		if (kind === 'gut') {
			const own = existsSync('.gutconfig.json')
				? JSON.parse(readFileSync('.gutconfig.json', 'utf8'))
				: {};
			const config = { ...own, dirs: [], tests, should_exit: true, should_exit_on_success: false };
			writeFileSync(join(dir, 'config.json'), JSON.stringify(config));
			args = [
				'--script',
				'res://addons/gut/gut_cmdln.gd',
				`-gconfig=${join(dir, 'config.json')}`,
				'-gexit',
				`-gjunit_xml_file=${join(dir, 'results.xml')}`
			];
		} else
			args = [
				'--script',
				'res://addons/gdUnit4/bin/GdUnitCmdTool.gd',
				'--ignoreHeadlessMode',
				'--continue',
				...tests.flatMap(t => ['--add', t]),
				'--report-directory',
				dir
			];
		const r = await start(args, { CRAPIFY_TESTS: tests.join('\n') }, limit, watch);
		const file = ['results.xml', 'report_1/results.xml'].map(f => join(dir, f)).find(existsSync);
		const suites = new Map();
		for (const [tag] of (file ? readFileSync(file, 'utf8') : '').matchAll(/<testsuite\s[^>]*>/g)) {
			const at = name => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1] ?? '';
			// GUT names the file, gdUnit4 its folder and its name. Inner classes come after the file's name.
			const names = [at('name'), `${at('package')}/${at('name')}.gd`].map(n =>
				n.startsWith('res://') ? n : `res://${n.replace(/^\/+/, '')}`
			);
			const suite = tests.find(t => names.some(n => n === t || /^[./]/.test(n.split(t)[1] ?? '')));
			if (!suite) continue;
			const failed = Number(at('failures')) + Number(at('errors'));
			suites.set(suite, (suites.get(suite) ?? 0) + failed);
		}
		return { r, suites };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const save = () => writeFileSync(stateFile, JSON.stringify(state));
const say = text => process.stdout.write(`${text}\n`);

if (mode === 'learn' || mode === 'again') {
	// On clean code: which tests pass here? `again` gives the red ones a second try.
	const stop = performance.now() + Number(time ?? 150_000);
	const tests =
		mode === 'again' ? Object.keys(state.red).filter(t => state.red[t] !== LATE) : named;
	if (kind === 'program') {
		for (const test of tests) {
			if (performance.now() > stop) {
				if (mode === 'learn') state.skipped.push(test);
				continue;
			}
			const r = await program(test, LIMIT);
			if (r.ok) {
				state.green[test] = r.ms;
				delete state.red[test];
			} else state.red[test] = r.why;
			say(`${r.ok ? 'ok' : 'FAIL'} ${test} ${r.ms} ms ${r.why}`);
			save();
		}
	} else if (tests.length) {
		const queue = [tests];
		for (let batch = queue.shift(); batch; batch = queue.shift()) {
			const left = stop - performance.now();
			const { r, suites } = await framework(batch, Math.max(left, SUITE), batch);
			say(r.out.slice(-3000));
			if (!r.stuck && !r.late) {
				for (const test of batch) {
					if (suites.get(test) === 0) {
						state.green[test] = r.ms;
						delete state.red[test];
					} else state.red[test] = suites.has(test) ? 'fails' : 'did not run';
				}
				save();
				continue;
			}
			// No report this time. What came before the last suite is known to end, so it goes again.
			const last = r.stuck ?? r.begun.at(-1);
			const before = r.begun.filter(t => t !== last);
			const after = batch.filter(t => t !== last && !before.includes(t));
			if (last) state.red[last] = LATE;
			if (after.length && last && stop - performance.now() > SUITE) queue.unshift(after);
			else if (mode === 'learn') state.skipped.push(...after);
			if (before.length) queue.unshift(before);
			save();
		}
	}
	save();
	process.exit(Object.keys(state.green).length ? 0 : 1);
}

// The quickest first, as the first one to fail settles it.
const tests = (named.length ? named : Object.keys(state.green))
	.filter(t => t in state.green)
	.sort((a, b) => state.green[a] - state.green[b]);
if (kind === 'program') {
	for (const test of tests) {
		const r = await program(test, state.green[test] * 4 + 15_000);
		if (!r.ok) {
			say(`FAIL ${test.replace('res://', '')}: ${r.why}`);
			process.exit(1);
		}
	}
} else if (tests.length) {
	const { r, suites } = await framework(
		tests,
		Math.max(...tests.map(t => state.green[t])) * 4 + 15_000
	);
	const bad = tests.find(t => suites.get(t) !== 0);
	if (bad || r.late) {
		const line = r.out
			.replace(/\x1b\[[\d;]*m/g, '')
			.split('\n')
			.map(l => l.trim())
			.find(l => /^\[Failed\]|^(FAILED|SCRIPT ERROR)|Parse Error/.test(l));
		say(
			`FAIL ${(bad ?? '').replace('res://', '')}: ${r.late ? 'took too long' : (line ?? '').slice(0, 160)}`
		);
		process.exit(1);
	}
}
