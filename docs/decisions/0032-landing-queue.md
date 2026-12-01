# 0032 — The clash-aware landing queue (M16): contract

- Status: proposed (contract first; the engine, API and Action follow in their own PRs)
- Date: 2026-12-01
- Follows: PLAN-V3.md F2, ADR 0031 (AI boundary), M15 triage (ADR-less; PLAN-V3 F1)

## Context

Teams running many agents get many green pull requests that don't fit together. GitHub's merge queue re-runs CI in
order but doesn't know that #7 calls a function #3 changes, and it can't put #3 first. Lanekeeper already has the
parts: the merge planner (API changers before their users, migrations in order), combined builds (R10) and triage
(F1). F2 runs them as a queue, in the customer's CI.

## Decision

### State

`LandingQueue` (packages/protocol/src/landing.ts): per repository and base branch, entries in landing order with a
state each (`queued`, `testing`, `merging`, `waiting_approval`, `landed`, `removed`), how they joined (`label`,
`auto`, `dashboard`), their triage tier, attempts, and why a removed one left (`failed_together`, `conflicts`,
`dequeued`, `closed`, `rejected`). Only pull request numbers, commit ids, tiers and states: no code. At most one
entry is `testing` or `merging` per base branch. `canTransition` is the state machine; `landed` and `removed` are
final (a pull request that comes back is a new entry).

The state lives on the team service (Team plan): a cancelled or concurrent workflow run must not lose or duplicate
the queue, and the dashboard shows it. Every write names the version it read; an older version gets `409` and the
Action reads again (optimistic concurrency, one D1 row per queue).

### Joining

- The `lanekeeper:land` label (configurable) on a pull request.
- `land: auto` in the repository config: contained and coordinated pull requests join on green CI.
- The dashboard's "Land" button.
- `needs_human` pull requests join as `waiting_approval` and move to `queued` on an approving review (or the
  dashboard's approve), never on their own.

### One run of the queue (the Action, `mode: land`; on label, on a schedule and on push to the base branch)

1. Read the queue (version v). Drop entries whose pull request closed (`closed`) or lost the label (`dequeued`);
   a changed head sends an entry back to `queued` with its tier recomputed.
2. Order the live entries with the merge planner (stable for ties: join time).
3. The head of the line (first `queued` entry): build and test it **together with every entry ahead of it that is
   already merging, and the base as of now** (the R10 machinery, the customer's own build/test commands). Write
   `testing` (v+1).
4. Green and allowed by policy: write `merging`, merge with GitHub's API using the customer's token, write `landed`.
   Then re-triage the rest against the new base.
5. Red: bisect over the batch to the pull request that breaks it, remove only that one (`failed_together`, with the
   failing command's first line as the note), comment why on it, and continue.
6. Without merge permission the queue degrades to "suggest order" (today's merge plan) and says so.

### API (Team plan; ci-scoped token writes, read scope reads)

- `GET /v1/repos/:repoId/queue?base=<ref>` → `LandingQueue` (an empty queue at version 0 when none exists).
- `PUT /v1/repos/:repoId/queue` body `LandingQueue` with the version read → `200` with the stored queue (version+1)
  or `409 stale_version` with the current one. The server validates the state machine against the stored queue:
  every entry's move must pass `canTransition`.
- `GET /v1/repos/:repoId/queue/events?since=<iso>` → landed and removed entries over time, for the dashboard's
  Landing view and the weekly report. Audit: `queue.landed` and `queue.removed` events.

## Consequences

- The queue needs a cloud token; without one the Action runs the M15 checks only.
- Landing order and combined runs happen in the customer's CI, so code never reaches the team service.
- One base branch's queue is serial (one combined run at a time); throughput comes from batching in a later
  milestone if trial teams need it.
