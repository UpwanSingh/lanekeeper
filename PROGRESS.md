# Lanekeeper — build progress

Running log for the build. Read this first every session. Plan: `docs/plan/PLAN.md`. Design: `docs/plan/DESIGN.md`.

## Milestones (PLAN.md §33)

| #   | Milestone                         | Status      | Evidence |
| --- | --------------------------------- | ----------- | -------- |
| M0  | Foundation                        | done        | `pnpm check` green locally (protocol 19 tests); CI matrix workflow written, not run (no push) |
| M1  | Git layer                         | done        | 24 git tests (worktrees incl. detached/unicode, uncommitted+untracked, renames, submodules ignored, merge-tree clean/conflict, snapshot leaves index/stash/refs/HEAD byte-identical, hostile config/env/paths/refs) |
| M2  | Parsing                           | done        | 170 analysis tests (Tier 1 TS/TSX/JS/Python, Tier 2 Go/Rust/Java/Kotlin/Swift/Ruby/C#/PHP, special files); 10k synthetic files parse in 5.2 s (budget 15 s), 194 MB RSS; built `dist/` verified for all tiers |
| M3  | Change model + rules              | done        | rules: 87 tests, 100% statements/branches/functions/lines, guard mutations caught; change model: 33 tests incl. 11 golden end-to-end scenarios (R1–R9 on real worktrees, merge-tree-confirmed R4, compatible-arity R2 downgrade, no-clash control); 2,000-line pre-edit projection < 50 ms |
| M4  | Store + daemon + CLI (v0.1)       | done        | store 8 tests; daemon 25 tests (engine on 3-worktree fixture, JSON-RPC over socket, watcher, single-instance lock, idle/close draining, auto-start incl. early-exit detection); CLI 8 e2e tests: `lk status` on a 3-worktree fixture shows the R2 clash, daemon auto-starts/stops, `kill -9` → next command restarts it; checkEdit over IPC p95 < 100 ms (in-process daemon) |
| M5  | Bench suite                       | in progress |          |
| M6  | Claude Code hooks + plugin        | todo        |          |
| M7  | MCP + other agents (v0.2)         | todo        |          |
| M8  | GitHub Action (v0.3)              | todo        |          |
| M9  | Website + docs                    | todo        |          |
| M10 | Cloud core (v1 part 1)            | todo        |          |
| M11 | Dashboard, Slack, billing (v1)    | todo        |          |
| M12 | Policies, audit, cost (v2 part 1) | todo        |          |
| M13 | SSO, self-host, hardening (v2)    | todo        |          |
| M14 | Release & launch readiness        | todo        |          |

## Environment (build machine)

- macOS 26.7 arm64, Node 26.12.1, pnpm 12.23 (installed globally via npm; no corepack in Node 26), git 2.56.
- Docker CLI present; daemon not running at start of build.
- No bun, wrangler, cosign or act installed globally at start.

## Decisions

- (D0) TypeScript 5.9.3 (plan pins 5.x); workspace packages export TS source, Node ≥ 23.6 runs it directly. ADR 0001.

- (D3) Daemon: lock-file single instance, private socket dir fallback, checkEdit compares before/after on one snapshot (no queue wait). ADR 0006.
- (D2) Change model diffs base vs a worktree snapshot commit; references are diffed lane-wide by target; R7 timestamp/table interleaving lowered to warn 0.7 for precision. ADR 0005.

- (D1) Local SQLite on Node uses the built-in `node:sqlite` module instead of `better-sqlite3` (no native
  builds; Node 26 has no better-sqlite3 prebuilds guaranteed). Minimum Node raised from 20 to 22.13
  (first release with `node:sqlite` unflagged). `bun:sqlite` stays the adapter for compiled binaries.
  See `docs/decisions/0002-sqlite-driver.md`.

## Open questions

- None blocking yet.

## Unverified in this environment

- M0: the 3-OS CI matrix has not run — pushing is not authorized in this build. Local macOS arm64 only.

## Follow-ups

- Fixed in M4: intermittent snapshot misses (git racy-clean protection lost on the copied index) — see ADR 0003. Regression test forces second-granularity stat checks.

- Parser cleanup (simplify findings left for later, behaviour-neutral): share one `makeSymbol`, one cursor walk with enclosing/shadow stacks, and one `refFrom` helper across typescript.ts / python.ts / tags.ts.
- Tier 2: no arity for callables; Ruby paren-less calls not detected; Kotlin one-line nested classes lost; overload additions in Java/C# show as signature changes (capped at warn).

- `catFileBatch` could fold into `runGit` once `runGit` supports stdin input and Buffer output (simplify finding, deferred).

- M10: define `Synced*` schemas as the base shape and have local schemas extend them, so sync is `Synced*.parse()` (zod drops local-only keys) instead of field-by-field stripping.
