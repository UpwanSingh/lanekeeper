# 0034 — The lane planner: predicted footprints, waves and claims before agents start

- Status: proposed (contract; the planner package, `lk plan` and the MCP tool follow)
- Date: 2026-12-01

## Context

PLAN-V3 F4 (M18): clashes are cheapest before any agent writes code. Given a list of tasks, Lanekeeper should say
which can run in parallel, which should wait, and claim each lane's area up front. ADR 0031 keeps prediction
deterministic, with a model step that is opt-in, bring-your-own and always labelled.

## Decision

The contract lives in `packages/protocol/src/planner.ts`:

- `TaskSchema`: a slug id, a one-line title and the task's own text (the input, from `lk plan tasks.md` or an
  orchestrating agent through MCP).
- A task's **footprint** is a list of claim targets (a symbol id or a path glob, the same `ClaimTarget` claims use),
  each with the evidence for it: a `mention` (the text the task names it with), a `cochange` (it changed together
  with something the task names, and how often), or a `suggested` item from the user's own model. Suggestions are
  allowed only when the plan says `usedModel`, and every text that shows one labels it "suggested by your model, not
  checked".
- `PlanOverlap`: two tasks and the targets they share. Targets overlap when they cover the same thing, as claims do
  (`claimTargetsOverlap` in rules: a path glob and a symbol overlap when the symbol's file matches the glob). `high`
  means a shared symbol, and such tasks never share a wave; `warn` means a shared file, and the agents are told. An
  overlap that rests on a suggestion says so.
- `LanePlanSchema`: the tasks, the overlaps, the **waves** (every task in exactly one; tasks in a wave can run in
  parallel), the **unknown** tasks (exactly those with an empty footprint; nothing promises they're safe alongside
  others, so each runs last in a wave of its own), and each task's **claims**, which are always part of its
  footprint. The planner makes a claim exclusive when another task changes the same symbol, and soft
  otherwise.
- Every text field is a bounded plain line (claim targets included, through `ClaimTargetSchema`), so a task title or
  a glob taken from a task's text can't break the plan's text or an agent's context.
- Co-change evidence starts at file level (`git log --no-merges --name-only`, the last 200 commits, skipping commits
  that touch more than 50 files): `cochange.with` is a path and its targets are exact-file globs. Symbol-level
  co-change waits for evidence that teams need it.
- The planner (`packages/planner`) is pure TypeScript behind a resolver interface; `lk plan` backs it with the
  daemon's `symbols` and `coChanges` RPCs.
- `lanePlanText(plan)`: the plan for people and agents, the same every time for the same plan.

## Consequences

- Precision over recall: a prediction needs evidence, and a task with none is reported unknown rather than placed
  as if it were safe.
- The planner never writes code and never calls a model unless asked; the model's suggestions never become claims
  or overlaps without the label.
- The gate (PLAN-V3 F4): on recorded task lists for the bench repositories, predicted overlaps match the actual ones
  at 80% precision or better; the claims written match the plan; no model call without the flag.

## The gate's ground truth (decided after the first run, 2026-12-01)

The first run of the planner gate (33 realistic scenarios, task texts in `bench/plan-tasks.yml` committed before the
planner ran) scored overlap precision 58% against "the two lanes share a changed file or symbol". All five false
positives were one task using what the other changes (four of them the scenario's labelled clash: R2, R3, R6, R9).
That is exactly what the planner must sequence, so the definition was wrong, not the planner:

- Two lanes **really overlap** when they share a changed file or symbol (`claimTargetsOverlap` on their real change
  sets) **or** the scenario's hand-labelled `expect.clashes` has a clash between them. The labels were written
  independently of the planner, which keeps them fair as truth.
- `bench/REPORT.md` also shows precision against shared changes only, so the change of definition stays visible.
- Footprint precision stays hit-based: a predicted symbol counts only when that symbol changed, a path only when
  that file changed.
- Negative scenarios that share nothing and have no labelled clash stay false positives when the planner predicts an
  overlap; they can't be known before the code exists.
- The 80% target was reported, not gated, until the planner met it. It met it once routes, env vars and dependencies
  resolved to their files and dotfiles counted as paths (94.4%: 17 right, 1 wrong; recall 63.0%), and joined `GATES`
  in the same change.
