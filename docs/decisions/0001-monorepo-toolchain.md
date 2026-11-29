# 0001 — Monorepo toolchain

- Status: accepted
- Date: 2026-11-25
- Milestone: M0

## Context

PLAN.md §4 fixes the stack: TypeScript strict ESM, pnpm workspaces + Turborepo, tsup, Vitest, Biome, zod.
Versions available on npm at build start (2026-11-25): typescript 7.0.2 (native Go compiler) and 5.9.3,
pnpm 12.23, turbo 2.11, vitest 5.1, biome 2.6, tsup 9.0, zod 4.6.

## Decision

- TypeScript **5.9.3**, not 7.x. The plan pins 5.x, and tsup's declaration build relies on the TypeScript JS
  API, which TypeScript 7 does not ship in a stable form.
- Workspace packages export their TypeScript source (`exports: ./src/index.ts`) and switch to `dist/` on
  publish through `publishConfig.exports`. Relative imports use `.ts` extensions with
  `allowImportingTsExtensions` + `rewriteRelativeImportExtensions`, and `erasableSyntaxOnly` is on, so Node
  ≥ 23.6 (type stripping) runs sources directly in development and tests.
- Pure packages (`protocol`, `rules`, `room`) typecheck their `src/` with `types: []`, so any Node, Bun or
  Workers API is a compile error. The only host globals they may use are declared in
  `types/pure-runtime.d.ts` (via `tsconfig.pure.json`) (TextEncoder).
- Zod 4 (`z.strictObject`, `z.partialRecord`, `.prefault`, built-in `z.toJSONSchema` for the config schema).
- pnpm 12 blocks dependency build scripts unless allowed in `pnpm-workspace.yaml` `allowBuilds`.
- Biome formats code and JSON; Markdown is excluded so plan documents stay byte-identical.

## Consequences

- No build step is needed to run tests or the CLI from source on modern Node; CI on Node 24 also runs source.
- Published packages need `pnpm build` (tsup) before `pnpm publish`.
