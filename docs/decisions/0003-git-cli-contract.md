# 0003 — Git CLI contract

- Status: accepted
- Date: 2026-11-25
- Milestone: M1

## Context

PLAN.md §7: shell out to `git` ≥ 2.38, never libgit2, never touch the user's index, stash or refs.
Docs read: `git help merge-tree`, `git help worktree`, `git help diff` from git 2.56.0 (2026-11-25), and
https://git-scm.com/docs/git-merge-tree.

## Contract

- Every call: `-c core.quotepath=off -c color.ui=false`, env `LC_ALL=C GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0`,
  10 s default timeout.
- `git worktree list --porcelain -z`: records of NUL-terminated `key value` fields, a blank field ends a record;
  keys `worktree`, `HEAD`, `branch refs/heads/…`, `detached`, `bare`, `locked [reason]`, `prunable [reason]`.
  The first record is the main worktree.
- `git diff --name-status -M -z <base>` compares the **working tree** to `<base>` (so committed, staged and
  unstaged changes all show). Rename records are `R<score>\0old\0new\0`; copies `C<score>\0src\0dst\0`.
  Untracked files come from `git ls-files --others --exclude-standard -z` (entries ending in `/` are nested repos).
- `git diff -U0 --src-prefix=a/ --dst-prefix=b/`: hunk headers `@@ -a[,b] +c[,d] @@` (omitted count = 1).
  Header paths with a space get a trailing TAB; paths with `"`, `\` or control characters are C-quoted even
  with `core.quotepath=off`.
- `git merge-tree --write-tree --name-only --messages -z A B`: exit 0 clean, 1 conflicted, other = error.
  Output: `<tree-oid>\0`, then conflicted paths each `\0`-terminated, then `\0`, then message records
  `<n>\0<path1>\0…<pathN>\0<type>\0<message>\0`. Conflict types like `CONFLICT (content)` are stable strings;
  message text is not.
- Snapshots of uncommitted lanes: a **persistent private index** per worktree at
  `<git-common-dir>/lanekeeper/index/<hex16(worktree)>`, seeded from a copy of the worktree's index whenever HEAD
  moves; then `git add -A -- :/`, `git write-tree`, and — only if the tree differs from `HEAD^{tree}` —
  `git commit-tree -p HEAD`, all with `GIT_INDEX_FILE=<private>` and a fixed identity/date. Keeping the private
  index (instead of a fresh temp copy each time) lets git refresh its stat cache, which the user's index can't
  get from us (we run with `GIT_OPTIONAL_LOCKS=0` and never write it): on a 10k-file repo a single-file lane
  recompute went from ~410 ms to ~55 ms p95. The result is a dangling commit; objects land in the shared object store, nothing else changes.
  The copy must keep the original index's mtime/atime: git decides which entries are "racily clean" (stat
  can't be trusted, content must be re-read) by comparing entry mtimes with the index file's own mtime, so a
  copy with a fresh mtime makes git trust stale stat data and miss same-size edits made in the same second the
  index was written. (Found as an intermittent test failure; reproduced with `core.checkStat=minimal`.)
  `git stash create` is not used (it writes to the shared stash machinery's object graph and is forbidden by the plan).

## Consequences

- Snapshot commit ids are a pure function of (tree, parent), so they double as cache keys.
- Dangling snapshot objects are reclaimed by the user's normal `git gc`.
