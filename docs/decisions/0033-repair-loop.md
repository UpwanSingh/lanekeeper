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

## Consequences

- Briefs and prompts stay on the developer's machine and in the customer's CI; the team service may store an
  outcome (codes and clash ids), never a brief.
- R1, R4 and the rest stay out of the loop until there is evidence an agent can fix them safely.
- The gate (PLAN-V3 F3) uses a scripted fake agent: R2, R3 and R6 golden scenarios repaired end to end, a wrong fix
  rejected by the re-check, a timed-out agent failing open.
