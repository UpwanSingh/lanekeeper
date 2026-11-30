# 0028 — Latency budgets in CI: enforced on Linux, warnings on the shared macOS and Windows runners

- Status: accepted
- Date: 2026-11-30
- Follows: PLAN.md §29 (hook p95 < 100 ms warm), ADR 0021, PROGRESS "Open questions"

## Context

Two end-to-end checks measure wall-clock time: the hook replay's p95 with a warm daemon (budget 100 ms) and a
projected edit (median of five, budget 50 ms). The hook's time includes starting Node. On GitHub's shared runners
that start-up alone, measured in the same test (`node -e 0`, p95 of ten), was 39–94 ms on macOS and around 80 ms or
more on Windows across the runs of 2026-11-29 and 2026-11-30, so the same commit passed and failed between runs (macOS
hook p95 78–154 ms; Windows 340–400 ms). On Ubuntu the budgets passed in every run. The owner's standing rule is
never to weaken a test to make it pass; the owner handed this decision to the working sessions.

## Decision

- The budgets stay as they are and are enforced on Linux CI and on every developer machine.
- On the macOS and Windows CI jobs, `LK_TIMING_ADVISORY=1` turns an overrun into a workflow warning
  (`::warning title=Latency budget::…`) with the measured number, through `e2e/fixtures/timing.ts`. The tests still
  run and print their numbers there; only the pass/fail moves.
- Functional assertions are untouched everywhere, including the fail-open deadlines (the hook gives up within its
  deadline when the daemon hangs or is killed) and the test that pins which modules `dist/hook.js` imports, which is
  what caught the one real hook regression so far (`node:crypto` on the hook path, PROGRESS 2026-11-29).
- Unit-level time bounds that guard against algorithmic blow-ups (glob matching, change-set collapsing, rule scale)
  stay enforced on every system.

## Consequences

- Master's macOS and Windows jobs fail only on functional problems. A real slowdown still fails on Linux and shows as
  a warning, with its number, on the other two.
- A slowdown that only exists on macOS or Windows would show as a warning, not a failure. Measuring on dedicated
  hardware, or a cheaper Windows hook path (for example the compiled binary), would let those budgets be enforced
  again.
- The Windows daemon-restart check fails on behaviour (no answer after a kill), not on time; it stays enforced, and
  its failure message now includes the daemon's log so the cause can be found.
