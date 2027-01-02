import pc from 'picocolors';
import type { Bug, BugResult, Fix, FixReport, GuardResult, Report } from './types.ts';

export const isCaught = (r: GuardResult): boolean =>
	r.verdict === 'caught' || r.verdict === 'timeout';
export const wasRun = (b: BugResult): boolean => b.results.some(r => r.verdict !== 'not-run');

export function summary(report: Report) {
	const tried = report.bugs.filter(wasRun);
	const caught = tried.filter(b => b.results.some(isCaught)).length;
	const score = tried.length ? Math.round((caught / tried.length) * 100) : null;
	return { planted: tried.length, caught, missed: tried.length - caught, score };
}

export const toJson = (report: Report): string =>
	JSON.stringify({ ...report, summary: summary(report) }, null, 2);

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const all = (n: number) => (n === 1 ? 'the only bug' : `all ${n} bugs`);

/** Why nobody noticed, in words that say what to do next. */
function reason(r: GuardResult): string {
	if (r.guard !== 'tests')
		return r.evidence ? `${r.guard} missed it: it ${r.evidence}` : `${r.guard} missed it`;
	if (r.verdict === 'not-exercised') return 'no test loads this file';
	if (r.reached === true) return 'tests run this line, but none of them checks the result';
	if (r.reached === false) return 'no test gets to this line';
	return 'tests stay green';
}

function headline(report: Report): string {
	const s = summary(report);
	if (!s.planted) return 'No bugs could be tried.';
	if (report.command === 'tests') {
		if (!s.missed) return `Your tests caught ${all(s.planted)}`;
		return `Your tests missed ${s.missed} of ${plural(s.planted, 'bug')}`;
	}
	const [only, another] = report.reviewers;
	if (only && !another)
		return only.caught === only.planted
			? `${only.name} caught ${all(only.planted)}`
			: `${only.name} missed ${only.planted - only.caught} of ${plural(only.planted, 'bug')}`;
	return s.missed
		? `${s.missed} of ${plural(s.planted, 'bug')} got past every reviewer`
		: `None of the ${s.planted} bugs got past every reviewer`;
}

const place = ({ bug }: { bug: Bug }) =>
	`${bug.file}:${bug.line}${bug.symbol ? ` (${bug.symbol})` : ''}`;

export function toTerminal(report: Report): string {
	const out: string[] = [
		'',
		pc.dim(`${plural(report.bugs.length, 'bug')} planted in ${report.cover.join(', ')}`),
		''
	];
	const missed = report.bugs.filter(b => wasRun(b) && !b.results.every(isCaught));
	for (const b of missed) {
		const nobody = !b.results.some(isCaught);
		const mark = nobody ? '💩' : pc.yellow('~ ');
		out.push(`${mark} ${pc.bold(b.bug.title)}  ${pc.dim(b.bug.id)}`);
		out.push(`   ${pc.cyan(place(b))}`);
		out.push(`   ${b.bug.why.replace(/\.$/, '')}`);
		out.push(
			`   ${pc.dim(
				b.results
					.filter(r => !isCaught(r) && r.verdict !== 'not-run')
					.map(reason)
					.join('; ')
			)}`
		);
		out.push('');
	}
	const caught = report.bugs.filter(b => b.results.every(isCaught));
	for (const b of caught) out.push(`${pc.green('✓')}  ${b.bug.title}  ${pc.dim(place(b))}`);
	if (caught.length) out.push('');
	out.push(pc.bold(headline(report)));
	if (report.reviewers.length) {
		out.push('');
		const width = Math.max(...report.reviewers.map(r => r.name.length), 8);
		out.push(pc.dim(`${'reviewer'.padEnd(width)}  caught  findings on clean code`));
		for (const r of report.reviewers) {
			const clean = r.cleanReviews
				? `${r.cleanFindings} in ${plural(r.cleanReviews, 'review')}`
				: '-';
			out.push(`${r.name.padEnd(width)}  ${`${r.caught}/${r.planted}`.padEnd(6)}  ${clean}`);
			if (r.models.length) out.push(pc.dim(`  ${r.models.join(', ')}`));
			for (const e of r.errors) out.push(pc.yellow(`  ${r.name}: ${e}`));
		}
	}
	for (const note of report.notes) out.push('', pc.yellow(note));
	out.push('');
	return out.join('\n');
}

export function toMarkdown(report: Report): string {
	const out = [`**${headline(report)}**`, ''];
	if (report.reviewers.length) {
		out.push('| Reviewer | Version | Caught | Findings on clean code |', '|---|---|---|---|');
		for (const r of report.reviewers)
			out.push(
				`| ${r.name} | ${[...r.models, r.version].filter(Boolean).join(', ') || '-'} | ${r.caught}/${r.planted} | ${r.cleanFindings} in ${plural(r.cleanReviews, 'review')} |`
			);
		out.push('');
	}
	const guards = [...new Set(report.bugs.flatMap(b => b.results.map(r => r.guard)))];
	out.push(
		`| Bug | Where | ${guards.join(' | ')} |`,
		`|---|---|${guards.map(() => '---|').join('')}`
	);
	const cell = (b: BugResult, guard: string) => {
		const r = b.results.find(x => x.guard === guard);
		if (!r || r.verdict === 'not-run') return '-';
		return isCaught(r) ? 'caught' : '**missed**';
	};
	const safe = (text: string) => text.replaceAll('|', '\\|');
	for (const b of report.bugs)
		out.push(
			`| ${safe(b.bug.title)} (${b.bug.id}) | \`${b.bug.file}:${b.bug.line}\` | ${guards.map(g => cell(b, g)).join(' | ')} |`
		);
	for (const b of report.bugs.filter(b => wasRun(b) && !b.results.every(isCaught))) {
		const fence = '`'.repeat(
			Math.max(3, ...[...b.bug.diff.matchAll(/`+/g)].map(m => m[0].length + 1))
		);
		out.push(
			'',
			`<details><summary>${inline(b.bug.title)} in <code>${xml(b.bug.file)}:${b.bug.line}</code></summary>`,
			'',
			b.bug.why,
			'',
			`${fence}diff`,
			b.bug.diff,
			fence,
			'',
			b.results
				.filter(r => !isCaught(r) && r.verdict !== 'not-run')
				.map(reason)
				.join('; '),
			'',
			'</details>'
		);
	}
	for (const note of report.notes) out.push('', note);
	return `${out.join('\n')}\n`;
}

/** Markdown is not read inside a summary tag, so code needs a tag of its own. */
const inline = (text: string): string => xml(text).replace(/`([^`]*)`/g, '<code>$1</code>');

const colored = (diff: string): string =>
	diff
		.split('\n')
		.map(l => (l.startsWith('-') ? pc.red(l) : l.startsWith('+') ? pc.green(l) : pc.dim(l)))
		.join('\n');

const fixed = (report: FixReport) => report.fixes.filter(f => f.status === 'fixed').length;

function fixHeadline(report: FixReport): string {
	const n = fixed(report);
	if (!report.fixes.length) return 'Your tests caught every bug, so there is nothing to fix';
	if (!n) return 'No new test held up';
	return n === 1
		? 'Wrote 1 test that passes on your code and fails with its bug'
		: `Wrote ${n} tests that pass on your code and fail with their bug`;
}

function outcome(fix: Fix): string {
	const reason = fix.reason?.replace(/\.$/, '');
	if (fix.status === 'fixed') return `new test in ${fix.file}`;
	if (fix.status === 'covered') return 'a test catches this by now';
	if (fix.status === 'harmless') return `probably harmless: ${reason}`;
	return `no test for it: ${reason}`;
}

/** `root` is given when the user is in a subfolder, where git apply would skip files elsewhere. */
export function fixToTerminal(report: FixReport, root?: string): string {
	const marks = {
		fixed: pc.green('✓ '),
		covered: pc.green('✓ '),
		harmless: pc.yellow('~ '),
		failed: '💩'
	};
	const out = [''];
	for (const f of report.fixes) {
		out.push(`${marks[f.status]} ${pc.bold(f.bug.title)}  ${pc.dim(f.bug.id)}`);
		out.push(`   ${pc.cyan(place(f))}`);
		out.push(`   ${outcome(f).replaceAll('\n', '\n   ')}`);
		if (f.doubt) out.push(`   ${pc.yellow(`worth a look: ${f.doubt.replace(/\.$/, '')}`)}`);
		out.push('');
	}
	if (report.patch) out.push(colored(report.patch.trimEnd()), '');
	out.push(pc.bold(fixHeadline(report)));
	if (report.applied) out.push(pc.dim('They are in your working tree, not committed'));
	else if (report.patchFile)
		out.push(
			'',
			`Read them above, then add them with:`,
			`git ${root ? `-C "${root}" ` : ''}apply "${report.patchFile}"`
		);
	const harmless = report.fixes.filter(f => f.status === 'harmless');
	if (harmless.length)
		out.push(
			'',
			pc.dim(
				`To mute harmless bugs, put their ids in .crapifyignore: ${harmless.map(f => f.bug.id).join(', ')}`
			)
		);
	out.push('');
	return out.join('\n');
}

export function fixToMarkdown(report: FixReport): string {
	const out = [`**${fixHeadline(report)}**`, ''];
	for (const f of report.fixes) {
		const [first = ''] = outcome(f).split('\n');
		out.push(`- ${f.bug.title} (\`${f.bug.file}:${f.bug.line}\`): ${first}`);
		if (f.doubt) out.push(`  - Worth a look: ${f.doubt}`);
	}
	if (report.patch) out.push('', '~~~~diff', report.patch.trimEnd(), '~~~~');
	return `${out.join('\n')}\n`;
}

const xml = (text: string): string =>
	text.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

const SHAPE =
	'M33 5C39.5 7.5 41.5 12 39.5 16C44 16.8 47.8 19 50 22.7A13 13 0 0 1 54.3 41.2C58 42.6 60 46.6 60 50.4C60 55.2 56.3 58 51.5 58H12.5C7.7 58 4 55.2 4 50.4C4 46.6 6 42.6 9.7 41.2A13 13 0 0 1 14 22.7C16.2 19 20 17.8 25.5 16.6C31.5 15.3 34.6 11.5 33 5Z';

/** A picture to share. Shows counts only: no code, paths or bug details. */
export function toCard(report: Report): string {
	const rows = report.reviewers.length
		? report.reviewers.map(r => ({ name: r.name, caught: r.caught, planted: r.planted }))
		: [{ name: 'tests', caught: summary(report).caught, planted: summary(report).planted }];
	const height = 210 + rows.length * 84;
	const body = rows
		.map((row, i) => {
			const y = 178 + i * 84;
			const step = Math.min(56, 600 / Math.max(1, row.planted));
			const size = step * 0.82;
			const marks = Array.from({ length: row.planted }, (_, n) => {
				const at = `x="${250 + n * step}" y="${y - 8 - size / 2}" width="${size}" height="${size}"`;
				return `<use href="#bug" ${at} fill="${n < row.caught ? '#e58b76' : 'none'}"/>`;
			}).join('');
			return `<text x="48" y="${y}" font-size="24" fill="#e2e8f0">${xml(row.name.slice(0, 14))}</text>${marks}<text x="952" y="${y}" font-size="24" fill="#e2e8f0" text-anchor="end">${row.caught}/${row.planted}</text>`;
		})
		.join('\n');
	return `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="${height}" viewBox="0 0 1000 ${height}" font-family="ui-monospace, Menlo, Consolas, monospace">
<symbol id="bug" viewBox="0 0 64 64"><path stroke="#e58b76" stroke-width="4" stroke-linejoin="round" d="${SHAPE}"/></symbol>
<rect width="1000" height="${height}" rx="12" fill="#1e293b"/>
<text x="48" y="78" font-size="32" font-weight="700" fill="#ffffff">${xml(headline(report))}</text>
<text x="48" y="114" font-size="18" fill="#94a3b8">filled: caught, hollow: missed</text>
${body}
<text x="48" y="${height - 32}" font-size="18" fill="#94a3b8">npx crapifyme</text>
</svg>
`;
}

export function toDetail(b: BugResult): string {
	const verdicts = b.results.map(r =>
		isCaught(r)
			? `${pc.green('✓')} ${r.guard} caught it${r.evidence ? `: ${r.evidence}` : ''}`
			: r.verdict === 'not-run'
				? `- ${r.guard} did not run`
				: `${pc.red('✗')} ${reason(r)}`
	);
	return [
		'',
		`${pc.bold(b.bug.title)}  ${pc.dim(b.bug.id)}`,
		b.bug.why,
		'',
		colored(b.bug.diff),
		'',
		...verdicts,
		...b.results
			.filter(r => r.review && !isCaught(r))
			.flatMap(r => ['', pc.bold(`What ${r.guard} wrote`), r.review!]),
		''
	].join('\n');
}
