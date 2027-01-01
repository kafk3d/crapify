// Turns real terminal output (stdin, with colours) into an animated SVG: node scripts/demo-svg.mjs "$ command" > out.svg
import { readFileSync } from 'node:fs';

const command = process.argv[2] ?? '';
const colors = { 31: '#f87171', 32: '#4ade80', 33: '#fbbf24', 36: '#67e8f9' };
const escape = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const rows = readFileSync(0, 'utf8').replace(/\s+$/, '').split('\n');
const line = 21;
const width = 940;
const height = 62 + (rows.length + 2) * line;

function spans(row) {
	let color = '#e2e8f0';
	let bold = false;
	let out = '';
	for (const part of row.split(/(\x1b\[\d+m)/)) {
		const code = /^\x1b\[(\d+)m$/.exec(part)?.[1];
		if (code === undefined) {
			if (part)
				out += `<tspan fill="${color}"${bold ? ' font-weight="700"' : ''}>${escape(part)}</tspan>`;
		} else if (code === '1') bold = true;
		else if (code === '2') color = '#94a3b8';
		else if (code === '22') [bold, color] = [false, '#e2e8f0'];
		else if (code === '39') color = '#e2e8f0';
		else color = colors[code] ?? color;
	}
	return out;
}

const text = (row, i, delay) =>
	`<text x="28" y="${68 + i * line}" xml:space="preserve" style="animation-delay:${delay.toFixed(2)}s">${row}</text>`;
const body = [
	text(`<tspan fill="#4ade80">$</tspan><tspan fill="#ffffff"> ${escape(command)}</tspan>`, 0, 0),
	...rows.map((row, i) => (row ? text(spans(row), i + 1, 0.9 + i * 0.09) : ''))
].filter(Boolean);

process.stdout
	.write(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escape(command)}">
<style>
text{font:14px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;opacity:0;animation:in .15s forwards}
@keyframes in{to{opacity:1}}
@media (prefers-reduced-motion:reduce){text{animation:none;opacity:1}}
</style>
<rect width="${width}" height="${height}" rx="10" fill="#1e293b"/>
<circle cx="28" cy="24" r="5" fill="#ef4444"/><circle cx="46" cy="24" r="5" fill="#fbbf24"/><circle cx="64" cy="24" r="5" fill="#22c55e"/>
${body.join('\n')}
</svg>
`);
