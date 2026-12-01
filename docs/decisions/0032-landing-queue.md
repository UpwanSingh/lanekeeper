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

Each entry may also carry:

- `failure` (required exactly when it was removed for `failed_together` or `conflicts`): the step that failed
  (`build`, `test`, `merge`), its exit code and the other pull requests in the run. Lanekeeper writes it from facts
  it has; never the command's output, which can contain code. The output stays in the comment on the pull request.
- `approvedBy`: the GitHub login that approved it. The safety rule is in the schema, not only in the Action: an entry
  whose tier is `needs_human`, or that has no tier, can't be `testing`, `merging` or `landed` without `approvedBy`.
- `runUrl`: the workflow run that tested it, on `https://github.com/<owner>/<repo>/actions/runs/<id>` only.
- `after`: the pull requests the merge planner puts before it, so the dashboard can say why it waits.

`via: "auto"` admits only `contained` and `coordinated` entries; the schema refuses anything else.

The state lives on the team service (Team plan): a cancelled or concurrent workflow run must not lose or duplicate
the queue, and the dashboard shows it. Every write names the version it read; an older version gets `409` and the
Action reads again (optimistic concurrency, one D1 row per queue).

### Joining

- The `lanekeeper:land` label (configurable) on a pull request.
- `land: auto` in the repository config: contained and coordinated pull requests join on green CI.
- The dashboard's "Land" button.
- `needs_human` (and untriaged) pull requests join as `waiting_approval` and move to `queued` on an approval, never
  on their own. An approval is a GitHub approving review by anyone with write access to the repository (GitHub
  already decides who may review), or the dashboard's Approve by a team admin or owner. `approvedBy` records who.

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
   `failure` saying which step, its exit code and what it ran with), comment the output on it, and continue.
6. Without merge permission the queue degrades to "suggest order" (today's merge plan) and says so.

### API (Team plan; ci-scoped token writes, read scope reads)

- `GET /v1/repos/:repoId/queue?base=<ref>` → `LandingQueue` (an empty queue at version 0 when none exists).
  Without `base`, the queue written last, else `main` until the Action's first run (the dashboard doesn't know the
  default branch).
- `PUT /v1/repos/:repoId/queue` body `LandingQueue` with the version read (ci token only) → `200` with the stored queue
  (version+1), or `409` with `{ error, queue }` (the stored queue, so the Action reads it and starts again):
  `stale_version` when another write came first, `bad_move` when an entry's move fails `canTransition`, a new entry
  joins in any state but `queued` or `waiting_approval`, a live entry disappears without being removed, or a landed
  or removed entry is rewritten. Final entries may drop off the end. An entry is its pull request plus `enqueuedAt`.
  Storage: one D1 row per repository and base branch (`landing_queues`, migration 0012), updated only where its
  version is still the one read.
- `GET /v1/repos/:repoId/queue/events?since=<iso>` → `{ events: LandingEvent[] }`, landed and removed entries over
  time, for the dashboard's Landing view and the weekly report. Audit: `queue.landed` and `queue.removed` events.

Dashboard (session cookie and CSRF, like every dashboard write):

- `POST /v1/repos/:repoId/queue/:pr/approve`: team admin or owner. `waiting_approval` → `queued`, sets
  `approvedBy` to the user's GitHub login. An SSO-only account has no GitHub login and approves with a review on
  GitHub instead. Audit `queue.approved`.
- `POST /v1/repos/:repoId/queue/:pr/land`: any member. Adds the pull request as `via: "dashboard"` with the head
  commit and tier of its latest CI report (`404 not_checked` before the Action has checked it), as `waiting_approval`
  unless that triage says `contained` or `coordinated`. Audit `queue.joined`.
- `POST /v1/repos/:repoId/queue/:pr/remove`: any member. → `removed` (`dequeued`). Audit `queue.removed`.

All three take `?base=` like the GET. The server makes these moves itself on the stored queue (same version check and `canTransition`), so a dashboard
click and a workflow run can't both win. The Action picks the change up on its next run.

### The Action, `mode: land` (as built)

Inputs: `land-label` (default `lanekeeper:land`), `merge-method` (`merge`, `squash`, `rebase`), `land-base` (default:
the pushed branch, else the repository's default branch) and `land-max` (most landings per run, default 10). Every run
of the queue:

1. Reads the queue and the open pull requests into the base, then triages each labeled or queued one against the base
   and the others (the M15 engine; combined builds off). One that needs a human, or has no triage, needs an approval:
   the latest decisive review of someone whose permission is `write` or `admin` (`maintain` reads as `write`) is
   `APPROVED` on the current head. A new head drops an earlier approval.
2. Syncs: closed → `removed/closed`; label gone (joined by label) → `removed/dequeued`; a fork → `removed/rejected`
   (the queue would run its code next to a write token); left `testing` or `merging` by an interrupted run →
   `queued`; labeled and not queued → joins. Orders the live entries with `planMerge` (ties by join time) and records
   each entry's `after`. Writes the queue if anything changed.
3. Lands from the head of the line: `testing` (attempts + 1, `runUrl` on github.com), then `landCheck`, which merges
   the head onto the base tip as a dangling commit and runs the build and test commands there. A merge conflict →
   `removed/conflicts` with `failure.step = merge`; a failed command → `removed/failed_together` with the step, exit
   code and `with` (what this run landed before it), and a comment on the pull request with the failing line. Passing
   → `merging`, GitHub's merge at exactly the checked head, `landed`, fetch the new base. After a landing the next head
   is triaged again on the new base and goes back to waiting if it now needs a human.
4. A write that comes back `409` stops the run (another run is active; the next one continues). Lanekeeper's own
   problems never fail the job.

GitHub contract (docs read 2026-12-01; API version 2022-11-28, as ADR 0009):

- `PUT /repos/{o}/{r}/pulls/{n}/merge` with `sha` and `merge_method`: `200` merged; `405` "if merge cannot be
  performed" (a required check or review, branch protection); `409` "if sha was provided and pull request head did
  not match"; `403`/`404` the token can't. 405 and 409 put the entry back to `queued` and stop the run; 403/404 too,
  with a notice that the queue only suggests an order until the job has `contents: write` and `pull-requests: write`.
  GitHub now recommends `merge-async`, which doesn't fit a run that must know the result before the next check; the
  synchronous endpoint stays until that changes.
- `GET /repos/{o}/{r}/pulls/{n}/reviews`: chronological; `state` uppercase (`APPROVED`, `CHANGES_REQUESTED`,
  `COMMENTED`, `DISMISSED`, `PENDING`); `commit_id` is the reviewed head.
- `GET /repos/{o}/{r}/collaborators/{login}/permission`: `permission` is `admin`, `write`, `read` or `none`.
- Merges made with `GITHUB_TOKEN` create no new workflow runs ("events triggered by the GITHUB_TOKEN will not create a
  new workflow run", except `workflow_dispatch` and `repository_dispatch`), so a run keeps landing until the queue is
  empty or `land-max`. The workflow triggers on `pull_request: [labeled, unlabeled]`, `pull_request_review:
  [submitted]`, `push` to the base and a `schedule` (at most every 5 minutes, default branch only), with a
  `concurrency` group per base so runs queue rather than overlap.

Policy: a rule with `ci: { requireApproval: true }` (optionally matched on paths or symbols) makes every change it
matches need a person: `approvalRules` gives the matching rule ids, which become the triage's `policyTags`
(`policy_requires_review`, so `needs_human`) in both the pull request check and the queue, with the org policy first.

Restart safety: an entry left `testing` by a cancelled run goes back to `queued` and is checked again (attempts keep
counting); one left `merging` whose pull request GitHub reports merged (`GET /pulls/{n}`, `merged: true`) is
recorded `landed`, never merged twice. Planner ages are when each pull request was opened (the older pull request's
migration goes first), falling back to when it joined.

Gate (PLAN-V3 F2), on the M8 fixture harness with real merges on the bare origin: `land-gate.test.ts` lands six pull
requests (an R2 pair whose user is older, a migration pair, a plain one and a policy-protected one) in the planner's
order with the project's tests green on every merge commit of main, holds the policy-protected one until a writer
approves it, and resumes runs cancelled while testing and after GitHub merged; `land.test.ts` removes only the pull
request that fails on top of what landed. With the planner's clashes ignored, the gate test fails (#1 lands first,
fails and is removed).

Not built yet: `land: auto` in the repository config, batching several pull requests into one combined run, and
`rejected` on a refused approval (a `CHANGES_REQUESTED` review leaves the entry waiting).

## Consequences

- The queue needs a cloud token; without one the Action runs the M15 checks only.
- Landing order and combined runs happen in the customer's CI, so code never reaches the team service.
- One base branch's queue is serial (one combined run at a time); throughput comes from batching in a later
  milestone if trial teams need it.
