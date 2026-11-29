# 0006 — Daemon IPC and lifecycle

- Status: accepted
- Date: 2026-11-25
- Milestone: M4

## Context

PLAN.md §11–13. Node APIs used (docs read 2026-11-25 for Node 26): `node:net` (`createServer().listen(path)`,
`connect(path)`), `fs.watch(dir, { recursive: true })` (supported on macOS, Windows and Linux since Node 20),
`node:sqlite` (ADR 0002), `node:util` `parseArgs`.

## Contract

- **Transport:** newline-delimited JSON-RPC 2.0 over a unix socket (`<git-common-dir>/lanekeeper/daemon.sock`) or a
  Windows named pipe (`\\.\pipe\lanekeeper-<hex16(pipeKey + commonDir)>`; `pipeKey` is 32 random bytes in the
  user's `~/.lanekeeper/pipe.key`, so another user of the machine can't predict and pre-create the pipe; on
  Windows clients use this name, never the endpoint record in `.git`; security review 2026-11-28, unverified on
  Windows, PROGRESS.md). Socket paths over 100 bytes (macOS limit ~104)
  fall back to `$XDG_RUNTIME_DIR` or `<tmp>/lanekeeper-<uid>/`, created 0700 and refused unless owned by the
  user and private — a shared `/tmp` path could be pre-created by another user to receive code. That directory
  depends on the environment, which callers don't share (an MCP client may launch the server with a minimal
  environment, without `TMPDIR`). So once it is listening, the daemon writes the socket path it bound to
  `daemon.endpoint` (0600) and removes it on close. Clients connect to the recorded path when there is one, else to
  the computed one (M14 fix: before it, a daemon started from such a client was unreachable from the CLI and hooks,
  which then failed open).
- **Methods and params** are zod schemas in `@lanekeeper/protocol` (`IpcParams`); errors use JSON-RPC codes plus
  `-32001` (path not inside a known worktree).
- **Start-up:** an exclusive lock file (`daemon.lock`, `O_EXCL`, holds the pid) decides the owner before any
  heavy work; a lock left by a dead pid is taken over. Only the owner removes the socket, endpoint, pid and lock files.
  Clients that find no daemon spawn a detached `lanekeeper daemon run --repo <root>` and retry until their
  deadline; if that child exits during start-up the call fails at once and the reason is in `daemon.log`.
- **Concurrency:** refreshes, reindexes and polls run through one queue in the engine. `checkEdit` never waits
  on it: it compares "before" and "after" clash sets computed from the same snapshot of change sets, so a
  refresh landing mid-check can't make existing clashes look introduced.
- **Shutdown:** idle (30 min default, requests and file events count as activity), `shutdown` RPC, SIGTERM/SIGINT,
  or RSS above 800 MB. In-flight requests get up to 3 s, then connections are dropped; nothing is scheduled
  after close starts.
- **State:** everything lives in `state.db` under the git common dir (0700), shared by all worktrees; the parse
  cache persists across restarts.

## Decision

As above. CLI exit codes: 0 ok / no high clashes, 1 high clashes or a refused claim, 2 usage/runtime error.

## Consequences

- Measured (in-process daemon, 3-worktree fixture): `checkEdit` round trip over the socket p95 < 100 ms in the
  test suite; dedicated perf budgets are enforced from M5/M6 (`pnpm perf`).
- Hooks (M6) call with a hard 250 ms deadline and no auto-start wait beyond it, so a cold or dead daemon costs
  at most that and the agent proceeds (fail open).
