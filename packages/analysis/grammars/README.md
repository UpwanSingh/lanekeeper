# Extra grammars

`@vscode/tree-sitter-wasm` does not ship Kotlin or Swift. These two WASMs were built on 2026-11-25 with
`tree-sitter-cli` 0.27.2 from `tree-sitter-kotlin` 0.3.8 and `tree-sitter-swift` 0.7.1 (npm sources):

```bash
npm i --legacy-peer-deps tree-sitter-cli@0.27.2 tree-sitter-kotlin@0.3.8 tree-sitter-swift@0.7.1
./node_modules/.bin/tree-sitter build --wasm -o tree-sitter-kotlin.wasm node_modules/tree-sitter-kotlin
./node_modules/.bin/tree-sitter build --wasm -o tree-sitter-swift.wasm node_modules/tree-sitter-swift
```

Both load under `web-tree-sitter` 0.27.2 (parser ABI 14). Rebuild when bumping the runtime.
