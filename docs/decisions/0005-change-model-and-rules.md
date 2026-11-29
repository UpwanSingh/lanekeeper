# 0005 — Change model and clash rules

- Status: accepted
- Date: 2026-11-25
- Milestone: M3

## Context

PLAN.md §9 (change model) and §10 (rules engine). No external API is involved beyond git (ADR 0003).

## Decision

**Change model** (`@lanekeeper/analysis/changes`)

- A lane's change set compares `mergeBase(laneHead, base)` with a **snapshot commit** of the worktree (ADR 0003),
  so committed, staged, unstaged and untracked work are all included, and the snapshot id is the cache key
  (stronger than the plan's "diff stat + mtimes" fingerprint, and free: the snapshot reuses the index stat cache).
- File contents come from one `git cat-file --batch` per recompute; parses are cached by blob oid.
- A repo-wide **symbol index** is built once per base commit; each lane resolves references through an
  overlay of its own changed files. Pre-edit projection uses the same overlay plus the projected file.
- Reference resolution: import / same-file / `this` / class-static → 0.95; unique bare name → 0.8 **only** where
  a bare name can legally come from another file (JS scripts without imports/exports, package-scoped Tier-2
  languages); ambiguous → 0.4 (kept, below every rule's threshold); unknown receivers and external packages →
  dropped. TS `paths`/`baseUrl`, `.js`→`.ts` specifiers, barrels (`export * from`) and Python package
  `__init__` re-exports are followed.
- "References added" are computed **lane-wide by target** (multiset of `usage|resolved`), not per enclosing
  function, so renaming or moving code never makes its existing calls look new.
- Renames/moves pair removed+added symbols of the same kind with equal body hash or token Jaccard ≥ 0.85
  (minimum 8 tokens, so trivial bodies never pair by accident).
- Syntax-error parses never produce `removed`/`added`; oversized/binary files keep only their special facts
  (lockfiles).
- `lanekeeper-ignore [R2,…]` comments travel as `suppressedRules` on the symbol change or reference; the rules
  engine honours them per rule (a rule-scoped comment never silences other rules).

**Rules engine** (`@lanekeeper/rules`, pure TS, 100% branch coverage)

- R2 compatibility uses arity: a call whose argument count fits the new arity, or a non-call use when the new
  arity accepts every old call shape, is reported as warn/0.6 ("may still fit") instead of high.
- R4 models hunks as intervals between line boundaries so "touching" matches git's merge exactly (adjacent
  changes conflict; an insertion next to an untouched line doesn't; identical deletions don't).
  `git merge-tree` results, when supplied, are authoritative.
- R7 timestamp interleaving on the same table is **warn 0.7**, not high (the plan's high would be noisy:
  Rails-style timestamped migrations to one table usually apply fine). Same sequence in one directory stays high.
- R9 routes are scoped to the workspace package (`apps/x`, `packages/x`, …) so two services may each own
  `GET /health`; env collisions need differing declared example values.
- Acknowledgements lapse when the clash's input fingerprint changes; suppressions are permanent.
- Merge planner: hard edges for R2/R3/R6 (API changer first) and R7 (older lane first); other clashes add a
  soft "smaller first" edge only when it creates no cycle; ordering runs over strongly connected components so
  lanes waiting behind a cycle keep their dependencies.

## Consequences

- Measured: pre-edit projection of a 2,000-line file < 50 ms (asserted in tests).
- Precision/recall of these choices is measured by the bench suite (M5); any rule that misses its gate is
  tuned there, not here.
