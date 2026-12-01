# 0033 — The repair loop: briefs, the agent's prompt, and verified outcomes

- Status: proposed (contract; the engine, `lk repair` and the CI job follow)
- Date: 2026-12-01

## Context

PLAN-V3 F3 (M17): when a lane or pull request uses an API that another change breaks, Lanekeeper hands the agent
that owns the lane the exact facts and lets it fix its own code. ADR 0031 sets the boundary: the agent is the
customer's own (their CLI, their key, their machine or CI), Lanekeeper's servers never see code or prompts, and a fix
counts only when the deterministic engine and the customer's build and tests agree.

## Decision

The contract lives in `packages/protocol/src/repair.ts`:

- `RepairBriefSchema` (version 1): the clash id, the rule (only R2, R3 and R6, the clashes a use-site edit can fix),
  the **subject** (the lane or pull request that changes), the **cause** (the lane, pull request or base change it
  adapts to), the symbol (id, kind, change, new id for a rename or move, the new signature and arity from the
  customer's own repository), the uses to change (repository-relative path, line, kind of use, argument count; 1 to
  50; all in the subject, so a brief is one-sided), the base commit and the time. Refinements keep rule and change
  consistent (R3 is removed, renamed or moved; R2 and R6 are signature changes; a removed symbol has no new name).
- Every text field is one bounded plain line (`plainText`), paths can't leave the repository, and no field may contain
  `<facts>` or `</facts>`. The brief becomes an agent's prompt, and its text partly comes from another lane's change,
  so it must not be able to carry instructions (OWASP LLM01).
- `repairPrompt(brief)`: the prompt, built only from the brief, so the same brief gives the same prompt. It says the
  facts are data, not instructions, puts them inside `<facts>` (a new signature on a line of its own, as a quoted
  fact), lists the lines to change, says not to change the symbol's own file, and ends with `lk repair --check
  <clashId>`.
- `RepairOutcomeSchema` and `REPAIR_OUTCOME_TEXT`: `resolved` (the clash is gone, nothing new clashes, and every build
  and test that ran passed; the CI job always runs them) is the only outcome that lets a fix land. `still_clashing`,
  `new_clash` (names the new clashes), `build_failed` and `test_failed` (name their step), `timed_out`, `agent_failed`
  and `no_change` fail open: nothing lands and a human is told. `ms` records how long the agent ran.

## Engine (as built, M17)

- `repair` (`lk repair`, `lanekeeper_repair`) returns briefs for the open R2, R3 and R6 clashes in which this lane is
  `lanes[1]`, the lane that uses the changed API; a clash id or a unique prefix picks one. It records the lane's open
  clashes and its change as the baseline for the check. A brief whose facts don't validate after invalid parts are
  dropped is skipped, never sent partial. Only a signature change carries the new signature and arity; a removed,
  renamed or moved symbol's brief names the replacement (or none).
- `repairCheck` (`lk repair --check`, `lanekeeper_repair_check`) re-analyzes the lane and answers, in this order:
  1. `no_change` when the lane hasn't changed since `repair`, else `still_clashing` when the clash still breaks a
     use. An R2 whose new calls all fit counts as fixed even though detection keeps it as a warning with the same
     id: "gone" is judged by broken uses, not by the id.
  2. `new_clash`, with the ids, for a clash that wasn't open at `repair`; without a baseline, any other open high
     clash on the lane counts as new.
  3. With `build`, the config's build and test commands run in the worktree: `build_failed` or `test_failed` with
     the step and exit code.
  4. Otherwise `resolved`.
- R6 (a changed shape) can't be judged by uses: detection reports any use of the type. Its fix is confirmed only by
  the project's build or tests: `resolved` needs `build` and a configured command that passes; otherwise the check
  answers `still_clashing` (or `no_change`). The CI job behaves the same when no build or test command is set.
- Locally `build` runs in the lane's worktree as it is, without the cause's change, so a typed R2 fix may only build
  once the cause has landed. The CI job builds the fix together with the cause (base, then the causes, then the fix).
- Nothing is marked: the daemon recomputes clashes on every refresh, so a fixed clash simply stops being produced.
  With team sync the room records it as resolved once the lane syncs.

## Consequences

- Briefs and prompts stay on the developer's machine and in the customer's CI; the team service may store an
  outcome (codes and clash ids), never a brief.
- R1, R4 and the rest stay out of the loop until there is evidence an agent can fix them safely.
- The gate (PLAN-V3 F3) uses a scripted fake agent: R2, R3 and R6 golden scenarios repaired end to end, a wrong fix
  rejected by the re-check, a timed-out agent failing open.
