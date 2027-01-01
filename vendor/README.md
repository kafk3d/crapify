`tree-sitter-gdscript.wasm` is built from the npm package `tree-sitter-gdscript` 6.1.0 (MIT), which ships no WebAssembly file:

```sh
npm pack tree-sitter-gdscript@6.1.0 && tar xzf tree-sitter-gdscript-6.1.0.tgz
npx tree-sitter-cli@0.27.3 build --wasm -o tree-sitter-gdscript.wasm package
```
