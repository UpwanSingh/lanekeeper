# 0004 — Parsing and symbol extraction

- Status: accepted
- Date: 2026-11-25
- Milestone: M2

## Context

PLAN.md §8. Docs read 2026-11-25: web-tree-sitter 0.27.2 README (Wasm compatibility, Basic usage) and its
`web-tree-sitter.d.ts`; https://tree-sitter.github.io/tree-sitter/4-code-navigation.html (tags queries).

## Contract

- `import { Parser, Language, Query } from "web-tree-sitter"`; `await Parser.init()` once; `Language.load(path)`;
  `parser.parse(text)` returns a `Tree` that must be `delete()`d (WASM memory). `node.walk()` returns a
  `TreeCursor` (`gotoFirstChild/NextSibling/Parent`, `nodeType`, `nodeText`, `nodeId`, `currentFieldName`,
  `currentDepth`) that must also be deleted. `new Query(language, source).matches(node)` for tags queries.
- web-tree-sitter ≥ 0.25 loads parser ABI 13–15. Grammar wasm files shipped by npm packages (all verified to load):
  tree-sitter-typescript 0.23.2 (ts, tsx, ABI 14), tree-sitter-javascript 0.25.0 (ABI 15), tree-sitter-python 0.25.0
  (ABI 15), tree-sitter-go 0.25.0, tree-sitter-rust 0.24.0, tree-sitter-java 0.23.5, tree-sitter-ruby 0.23.1,
  tree-sitter-c-sharp 0.24.0, tree-sitter-php 0.24.2, @tree-sitter-grammars/tree-sitter-kotlin 1.1.0.
  tree-sitter-swift 0.7.1 ships no wasm. `packages/analysis/grammars/tree-sitter-swift.wasm` (ABI 14) was built
  from that package's shipped `parser.c`: `npm pack tree-sitter-swift@0.7.1`, extract, then
  `npx -y tree-sitter-cli@0.26 build --wasm -o tree-sitter-swift.wasm .` (tree-sitter-cli 0.26.13, wasi-sdk-29).
- The grammar packages carry native install scripts; they are devDependencies with builds denied in
  `pnpm-workspace.yaml`. The published package and the compiled binary ship the `.wasm` files in `grammars/`
  (`registry.grammarPath` checks there first).

## Decision

- **Tier 1 (TS, TSX, JS, Python)** walks the syntax tree in code rather than tags queries, for exact qualified
  names, export status, signatures and arity. **Tier 2** uses tags queries (`@definition.*`, `@reference.*`)
  and is loaded lazily.
- Hashes are `hex16` of leaf tokens with comments, whitespace, `;` and trailing commas removed.
- **TS/JS signatures ignore plain parameter names** (callers pass arguments by position, so a rename never
  breaks a caller and must not raise R2). Destructured parameter shapes, optional/rest markers, types,
  default presence (not value), type parameters, return type, async/generator count.
  **Python signatures include parameter names** (keyword arguments) and call-semantics decorators
  (`@property`, `@staticmethod`, `@classmethod`, `@cached_property`, `.setter`).
- Class signature = heritage + fields + constructor parameters (not method signatures, which are their own
  symbols), so a method change doesn't also report a type-shape change. Namespace symbols keep constant hashes.
- Each callable records its arity `{min, max|null}` and each call its argument count, so rules can tell a
  compatible signature change (new optional parameter) from a breaking one.
- Python docstrings are excluded from body hashes.
- Container symbols (classes, interfaces, modules) exclude their member definitions from the body hash, so a
  method edit doesn't also report the class as changed. Python `@x.setter` merges into the `@property` symbol.
- Tier 2 drops parameter names from signature hashes except in Swift (argument labels are part of the call).
- `;` and trailing commas are formatting in TS/JS/Java/C#/Go/Kotlin/PHP; Rust keeps `;` (statement vs value) and
  Python keeps trailing commas (`(1,)` is a tuple).
- Precision guards: imports shadowed by parameters/locals are not references; routes need a server-like receiver
  (`app`, `router`, `*Router`…), a handler argument and a non-test file; files with syntax errors are marked
  `partial` (consumers must not report missing symbols as removed); oversized/binary files are `skipped`.
- Parse failures never throw: they are reported through `setParseErrorHandler` and the file comes back `skipped`.

## Consequences

- Measured on the build machine: 10,000 synthetic files (13 MB, 70% TS / 20% Python / 10% TSX) parse in 5.2–5.9 s
  single-threaded, 191 MB RSS (`node packages/analysis/scripts/perf-parse.ts`).
