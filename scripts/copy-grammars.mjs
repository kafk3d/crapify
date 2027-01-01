import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'grammars');
mkdirSync(out, { recursive: true });

const grammars = {
	'tree-sitter-typescript': ['tree-sitter-typescript.wasm', 'tree-sitter-tsx.wasm'],
	'tree-sitter-javascript': ['tree-sitter-javascript.wasm'],
	'tree-sitter-python': ['tree-sitter-python.wasm']
};

for (const [pkg, files] of Object.entries(grammars)) {
	const dir = join(root, 'node_modules', pkg);
	for (const file of files) copyFileSync(join(dir, file), join(out, file));
	copyFileSync(join(dir, 'LICENSE'), join(out, `${pkg}.LICENSE`));
}

// This one is not published as WebAssembly, see vendor/README.md.
for (const end of ['wasm', 'LICENSE'])
	copyFileSync(
		join(root, `vendor/tree-sitter-gdscript.${end}`),
		join(out, `tree-sitter-gdscript.${end}`)
	);
