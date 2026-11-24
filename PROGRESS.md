# Lanekeeper — build progress

Running log for the build. Read this first every session. Plan: `docs/plan/PLAN.md`. Design: `docs/plan/DESIGN.md`.

## Milestones (PLAN.md §33)

| #   | Milestone                         | Status      | Evidence |
| --- | --------------------------------- | ----------- | -------- |
| M0  | Foundation                        | done        | `pnpm check` green locally (protocol 19 tests); CI matrix workflow written, not run (no push) |
| M1  | Git layer                         | done        | 24 git tests (worktrees incl. detached/unicode, uncommitted+untracked, renames, submodules ignored, merge-tree clean/conflict, snapshot leaves index/stash/refs/HEAD byte-identical, hostile config/env/paths/refs) |
| M2  | Parsing                           | in progress |          |
| M3  | Change model + rules              | todo        |          |
| M4  | Store + daemon + CLI (v0.1)       | todo        |          |
| M5  | Bench suite                       | todo        |          |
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

- (D1) Local SQLite on Node uses the built-in `node:sqlite` module instead of `better-sqlite3` (no native
  builds; Node 26 has no better-sqlite3 prebuilds guaranteed). Minimum Node raised from 20 to 22.13
  (first release with `node:sqlite` unflagged). `bun:sqlite` stays the adapter for compiled binaries.
  See `docs/decisions/0002-sqlite-driver.md`.

## Open questions

- None blocking yet.

## Unverified in this environment

- M0: the 3-OS CI matrix has not run — pushing is not authorized in this build. Local macOS arm64 only.

## Follow-ups

- M3: build the lane change set from `diff base..snapshotCommit` (untracked files become ordinary adds, snapshot oid is the cache fingerprint) and read file contents with one batched `git cat-file --batch` instead of one process per file.

- M10: define `Synced*` schemas as the base shape and have local schemas extend them, so sync is `Synced*.parse()` (zod drops local-only keys) instead of field-by-field stripping.
