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
- `PlanOverlap`: two tasks and the targets they share. `high` means the same symbol, and such tasks never share a
  wave; `warn` means the same file, and the agents are told. An overlap that rests on a suggestion says so.
- `LanePlanSchema`: the tasks, the overlaps, the **waves** (every task in exactly one; tasks in a wave can run in
  parallel), the **unknown** tasks (exactly those with an empty footprint: the plan can't promise they run safely
  alongside others, and says so instead of guessing), and each task's **claims**, which are always part of its
  footprint. The planner makes a claim exclusive when another task changes the same symbol, and soft
  otherwise.
- Every text field is a bounded plain line, so a task title can't break the plan's text or an agent's context.
- `lanePlanText(plan)`: the plan for people and agents, the same every time for the same plan.

## Consequences

- Precision over recall: a prediction needs evidence, and a task with none is reported unknown rather than placed
  as if it were safe.
- The planner never writes code and never calls a model unless asked; the model's suggestions never become claims
  or overlaps without the label.
- The gate (PLAN-V3 F4): on recorded task lists for the bench repositories, predicted overlaps match the actual ones
  at 80% precision or better; the claims written match the plan; no model call without the flag.
