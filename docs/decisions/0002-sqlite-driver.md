# 0002 — SQLite driver for the local store

- Status: accepted
- Date: 2026-11-25
- Milestone: M0 (applies from M4)

## Context

PLAN.md §4 names `better-sqlite3` (Node) / `bun:sqlite` (compiled binary) behind an adapter. The build machine
runs Node 26, and better-sqlite3 is a native addon that needs a prebuilt binary or a compiler toolchain per
Node ABI. Node ships a built-in synchronous SQLite binding, `node:sqlite` (`DatabaseSync`), unflagged since
Node 22.13 / 23.4. Docs: https://nodejs.org/api/sqlite.html (read 2026-11-25).

## Contract

`new DatabaseSync(path)`, `db.exec(sql)`, `db.prepare(sql)` → `StatementSync` with `run(...params)`,
`get(...params)`, `all(...params)`; named parameters via an object; `db.close()`. WAL and busy_timeout set by
`PRAGMA`.

## Decision

Use `node:sqlite` on Node and `bun:sqlite` in Bun-compiled binaries, behind the same small adapter
(`exec`, `run`, `get`, `all`, `transaction`). Raise the minimum Node version from 20 to **22.13**.

## Consequences

- No native build, no prebuild matrix, no install scripts for the CLI package.
- Node 20 users must upgrade (Node 20 is end-of-life since 2026-04-30).
