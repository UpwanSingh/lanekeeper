# 0001 — Parsing with web-tree-sitter and prebuilt grammar WASMs

- Status: accepted
- Date: 2026-11-25
- Integration / API: `web-tree-sitter` 0.27.2; grammar WASMs from `@vscode/tree-sitter-wasm` 0.3.1
- Docs read: https://github.com/tree-sitter/tree-sitter/blob/master/lib/binding_web/README.md (2026-11-25);
  `web-tree-sitter.d.ts` shipped in 0.27.2 (API verified against the typings, see below).
  `tree-sitter.github.io` (tags-query conventions) was unreachable from the build environment (DNS blocked); the
  tags conventions were not re-verified. Lanekeeper does **not** depend on them: it ships its own queries with
  its own capture names (see Decision).

## Context

PLAN §8 requires portable parsing (no native builds) for Tier 1 (TS, TSX, JS, Python) and Tier 2 (Go, Rust, Java,
Kotlin, Swift, Ruby, C#, PHP). We need per-language definitions, references and imports, plus signature and body
normalization.

## Contract (as verified)

Runtime (`web-tree-sitter` 0.27.2, ESM):
- `import { Parser, Language, Query } from "web-tree-sitter"`; `await Parser.init(moduleOptions?)` once per process.
- `const lang = await Language.load(pathToWasm)`; `lang.abiVersion: number`.
- `const parser = new Parser(); parser.setLanguage(lang); const tree = parser.parse(text); tree.rootNode; tree.delete()`.
- `new Query(lang, source)`; `query.captures(node): QueryCapture[]` where `QueryCapture = { patternIndex, name, node }`;
  `query.matches(node): QueryMatch[]`.
- `Node`: `type`, `isNamed`, `hasError`, `text`, `startIndex`, `endIndex`, `startPosition.{row,column}`,
  `endPosition`, `parent`, `children`, `namedChildren`, `childForFieldName(name)`, `descendantsOfType(types)`.
- ABI: `>= 0.25.0` loads parser ABI 13–15. README warns that WASMs built with an old dynamic-linking format fail
  to load even when the ABI is in range.

Grammars: `@vscode/tree-sitter-wasm` 0.3.1 ships `wasm/tree-sitter-{typescript,tsx,javascript,python,go,rust,java,
ruby,c-sharp,php}.wasm` (ABI 14/15). Verified on 2026-11-25: each of these loads under web-tree-sitter 0.27.2, parses
a sample, and answers a `Query`. `tree-sitter-wasms` 0.1.13 was tested and **fails to load** (old linking format) —
rejected. Kotlin and Swift are not in the VS Code bundle; see Consequences.

## Decision

- Depend on `web-tree-sitter` for the runtime and `@vscode/tree-sitter-wasm` for grammar binaries; locate WASMs
  at runtime via `createRequire(import.meta.url).resolve("@vscode/tree-sitter-wasm/package.json")`.
- Lazy-load one `Language` per language id and cache compiled `Query` objects per (language, query name).
- Queries are Lanekeeper's own (`packages/analysis/src/parse/queries/*.ts`), with capture names
  `@def.<kind>` / `@def.name` / `@ref.<kind>` / `@import.*`. We do not rely on upstream `tags.scm`.
- Signature/body normalization and `exported` detection are done in TypeScript per language adapter, not in
  queries (predicates vary across grammar versions).
- Trees are always `delete()`d after extraction (WASM memory is not garbage collected).

## Consequences

- Tests: `packages/analysis/test/parse/*.test.ts` pin node type names used by the queries per grammar version;
  a grammar upgrade that renames nodes fails these tests loudly.
- Kotlin and Swift Tier-2 support requires building WASMs with the tree-sitter CLI (`tree-sitter build --wasm`),
  which needs a wasi-sdk download. Status of that build is recorded in PROGRESS.md (M2).
- Re-check this ADR when bumping `web-tree-sitter` (ABI table) or `@vscode/tree-sitter-wasm` (node names).
