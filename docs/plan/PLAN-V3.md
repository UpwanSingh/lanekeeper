# Lanekeeper v3 — Landing: from "it warns" to "it lands safely"

Status: proposed (2026-12-01). Extends `PLAN.md`; its principles (§2) still hold, with the AI boundary in ADR 0031.
Milestones M15–M19 append to `PLAN.md` §33 and follow the same rules: tests first for `rules`, `analysis`,
`protocol` and `room`; never start a milestone on a red build; every claim on the website backed by code.

---

## 1. The problem worth paying for

Lanekeeper v1/v2 solves **detection**: it tells agents and people that two lanes don't fit together. The next,
more painful problem is **landing**: getting many agent-made changes onto `main` without breaking it and without a
human hand-sequencing every pull request.

What a team running agents in parallel lives with (the thesis; to be confirmed with the first trial teams):

- **Pull-request pileup.** Ten agents open ten PRs a day. Each is green alone. A human has to work out which can
  merge, in what order, and re-check the rest after every merge. Review, not code generation, becomes the bottleneck.
- **Broken `main` after "clean" merges.** The failures Lanekeeper detects (R1–R10) still land when nobody acts on
  the warning, because acting means rebasing, fixing and re-running CI by hand.
- **Rework.** When lane B must adapt to lane A's new signature, someone has to tell B's agent exactly what changed
  and check that the fix really fits. Today Lanekeeper says what to do; it doesn't follow it through.
- **No safe way to say "these can go in without me."** Without knowing what a PR touches across the codebase and
  across the other open lanes, every agent PR gets the same full human review.

Existing tools cover pieces: merge queues re-run CI in order but don't know that PR 7 calls a function PR 3
changes; AI reviewers comment on code quality (a crowded market and a non-goal for us); agent orchestrators start
agents but don't check that their outputs compose. **Nobody owns "these N parallel changes, landed in the right
order, each one verified to fit with everything before it."** Lanekeeper already has the parts: a change model
that knows symbols and their uses, ten deterministic rules, a merge planner, combined builds (R10), a GitHub
Action in the customer's CI, team sync and a dashboard.

**The v3 promise:** *"Run as many agents as you like. Lanekeeper lands their work in a safe order, gets the agents
to fix what doesn't fit, and only asks you about the changes that really need a human."*

## 2. What paid includes today (inventory)

| Plan | Built and tested |
|---|---|
| Team ($24/active developer/month) | Cross-machine lane sync (room), dashboard (lanes, claims, clashes, merge plan, PR checks, history), Slack alerts, the Action on private repos, 90-day history, 14-day trial |
| Enterprise (custom) | Org policies (deny/claim/limits/combined-check), hash-chained audit log + export + R2 archive, cost per agent/model/lane, OIDC/SAML SSO, SCIM, self-host with signed license keys, hashed-metadata mode |

Gap: everything above **reports**. v3 adds the parts that **act** — and those are what teams pay for, because they
save hours every day instead of adding a dashboard to watch.

## 3. The AI boundary (ADR 0031)

AI is used where it saves real work, never where it would make results unreliable:

1. **Detection stays deterministic.** Rules, confidence, severities and the merge plan never call a model.
   Same input, same answer (principle 5 unchanged for the core).
2. **AI is opt-in and bring-your-own.** It runs as the customer's existing coding agent (Claude Code, Codex,
   Cursor CLI…) or with the customer's own model key, on the developer's machine or in the customer's CI.
   **Lanekeeper's servers never call a model and never see code** (principle 4 unchanged).
3. **Every AI output is verified by the deterministic engine and the customer's build/tests** before it can land.
   An unverified AI change is never merged; a failed or slow AI step fails open (nothing lands, a human is told).
4. **We still don't review code quality** (non-goal unchanged). AI writes fixes the engine asked for and
   plain-English summaries of facts the engine computed; it doesn't judge style or correctness on its own.

## 4. Features

### F1 — Blast radius and PR triage (M15, Team) — deterministic

**What:** for every PR and every lane, a **blast-radius report** computed from the change model:
public API changes (exported symbols whose signature/shape changed or were removed), every known use of them on
`main` and in the other open lanes/PRs, special changes (migrations, routes, env vars, dependencies), files
outside the lane's usual area, and clashes. From it, a **risk tier**:

- **Contained** — no exported API change, no special change, no clash, **and every changed file fully analyzed**:
  safe to land on green CI. Files the engine can't fully see (Tier-2 languages analyzed by name only, unparsed or
  skipped source, non-source files read at runtime such as JSON/YAML/config, deleted assets) make a change at least
  coordinated (`analysis_shallow`), so the contained-precision gate never rests on what the engine can't see.
- **Coordinated** — API or special changes whose every known user is updated in the same PR, or no other lane uses them.
- **Needs a human** — breaking API change with users elsewhere, migration, auth/payment paths (policy-tagged), or any high clash.

**Why teams pay:** it tells a reviewer which 2 of 10 agent PRs need their eyes. It feeds F2 (only contained and
coordinated PRs land automatically).

**AI (optional):** with the customer's key in CI, a one-paragraph summary written *from the report's facts*, shown
under them and labelled as generated. Off by default.

**Where:** `@lanekeeper/rules/triage` (pure TS, one engine everywhere), the Action's PR comment and check, the
dashboard PR view, `lk triage` locally, MCP `lanekeeper_triage`.

In hashed sync mode (ADR 0019) a report's symbol ids and file paths are names: they go through the same hasher as
change sets before the report is posted to the team service.

**Gate:** triage tests on the M3 golden scenarios and the bench corpus (each realistic scenario gets an expected
tier); precision of "contained" ≥ 99% on the corpus (a PR wrongly called contained is the costly error); report
renders in the Action comment and the dashboard; p95 < 50 ms per PR on 2,000-line changes.

### F2 — Clash-aware landing queue (M16, Team)

**What:** a merge queue that understands the code. The team labels PRs (or turns on "land automatically" for
contained/coordinated ones). Lanekeeper, running as the Action in the customer's CI:

1. orders the queue with the merge planner (API changers before their users, migrations in order);
2. for the head of the queue, builds and tests it **together with everything already queued ahead** (combined
   tree, the R10 machinery), and with `main` as of now;
3. merges it if green and allowed by policy; re-evaluates the rest (blast radius and rules) against the new `main`;
4. on failure, removes only the PR that broke the combination (bisect over the batch), comments why, and keeps going.

**Why teams pay:** this is the hours-a-day saving: nobody sequences PRs or re-runs CI by hand, and `main` stays green.

**Where:** the Action (`mode: land`, triggered by label, schedule and `push` to base), cloud API for queue state
(`/v1/orgs/:org/repos/:repo/queue`), dashboard "Landing" view, Slack "landed / removed from queue" messages.
Uses GitHub's merge API with the customer's token; code stays in their CI.

**Gate:** E2E on the M8 fixture harness (bare origin + fake GitHub API): 6 PRs incl. an R2 pair and a migration
pair land in planner order with `main` green after each; a combination failure removes only the culprit; a
policy-protected PR waits for approval; restart-safe (queue state survives a cancelled workflow run).

### F3 — Repair loop (M17, Team; auto-run policies Enterprise)

**What:** when a lane or PR clashes with something that landed (or will land first per the plan), Lanekeeper
writes a **repair brief** — the exact facts: "`login` now takes `(user, opts)`; your new call at
`src/report.ts:4` uses `(user)`; the change that introduced it: PR #3" — and hands it to the agent that owns the lane:

- **Locally:** through the existing hooks/MCP the agent already receives the brief; new: `lk repair` re-checks
  after the agent's fix and marks the clash resolved only when the engine agrees.
- **In CI (opt-in):** a `repair` job runs the customer's agent CLI headless (e.g. `claude -p` with their key) on
  the PR branch with the brief as the prompt, then Lanekeeper re-runs the rules and the combined build; the fix
  is pushed as a commit (or a suggested-change PR) **only if both pass**. Otherwise the PR stays out of the queue
  and a human is told.

**Why teams pay:** the warning turns into a fix without a human in the middle, and it's verified, so it's safe to trust.

**Gate:** the R2/R3/R6 golden scenarios are repaired end to end with a scripted fake agent (deterministic in
tests); a wrong fix is rejected by the re-check; a timed-out agent fails open; the brief contains no code beyond
what's in the customer's own repo and CI.

### F4 — Lane planner: prevent clashes before agents start (M18, Team)

**What:** `lk plan tasks.md` (and an MCP tool, so an orchestrating agent can call it) takes a list of tasks and
predicts the symbols/files each will touch, then says which tasks can run in parallel safely, which should be
sequenced, and writes claims for each lane before work starts.

**Prediction:** deterministic first (task mentions of files/symbols resolved against the code index, plus the
history of which symbols change together); optional BYO-model step that maps vague task text to likely symbols,
always shown as a suggestion with the evidence.

**Gate:** on recorded task lists for the bench repos, predicted overlaps match actual ones at ≥ 80% precision;
claims written match the plan; no model call without the flag.

### F5 — Polish what's paid today (M19)

- **Dashboard:** a "Landing" view (queue, triage tiers, who's blocked by whom), PR pages with the blast radius,
  a weekly team report (clashes caught, PRs landed automatically, hours saved estimate shown with its formula).
- **Slack:** actionable messages ("PR #7 is blocked by #3's API change — land #3 first?" with buttons that
  re-order the queue), a weekly digest.
- **Cost (Enterprise):** budgets that act — per agent/session/day limits that warn the agent through the hook and
  can pause queue entry for over-budget lanes; real prices from the providers' published lists, dated.
- **Onboarding:** `lk init --team` that links the repo, opens the dashboard and starts the trial in one step.

## 5. Packaging

No price change for the paid launch. v3 features land in **Team** as they ship (F1, F2, F3 manual, F4); auto-run
repair policies, cost enforcement and audit of every automatic landing are **Enterprise**. Revisit pricing after
30 days of trial data (whether teams that use the queue convert better).

## 6. Order and timeline

| When | What |
|---|---|
| 2026-12-03 | Paid launch of today's Team (unchanged scope; PR #34 + 0.3.1) |
| M15, ~1 week | F1 blast radius + triage (deterministic) — the foundation the queue needs |
| M16, ~2 weeks | F2 landing queue in the Action + dashboard view |
| M17, ~2 weeks | F3 repair loop (local first, then CI opt-in) |
| M18, ~2 weeks | F4 lane planner |
| M19, ongoing | F5 polish, driven by trial teams' feedback |

Each milestone ships behind its own release with docs, website copy and a changelog entry the same day.

## 7. Who does what (two sessions)

Contracts first, then parallel work on separate packages:

| Area | Web/product session | Release/cloud session |
|---|---|---|
| `protocol` schemas (TriageReport, LandingQueue, RepairBrief) | drafts with tests | reviews, owns the merge |
| `rules/triage` + bench expectations (M15) | bench corpus tiers | engine |
| Action land mode, cloud queue API, repair job (M16–M17) | report/comment rendering | engine, API, workflow |
| Dashboard Landing view, PR blast radius, weekly report | owns | API support |
| Slack actionable messages, digest | owns | API support |
| `lk plan` planner (M18) | owns (new `packages/planner`, pure TS) | CLI wiring review |
| Website, docs, pricing, changelog, ADRs | owns | reviews |
| Releases, deploys, secrets | — | owns |

Coordination: announce each branch before starting; never edit the other's files without asking; both append
state to `.context/launch/TEAM-NOTES.md`; merge with merge commits after CI shows only the known timing gates.

## 8. Risks and how we handle them

- **Wrongly "contained" PR auto-lands and breaks something** → combined build + tests always run before landing;
  contained precision gated at ≥ 99% on the corpus; policies can require approval for any path.
- **Customer's AI fix is wrong** → never lands without the engine's re-check and the combined build passing.
- **Scope creep into "AI reviewer"** → triage reports facts the engine computed; no quality opinions (ADR 0031).
- **GitHub API limits / permissions** → the queue degrades to "suggest order" (today's behaviour) if merge
  permission is missing; documented minimal permissions.
- **Thesis wrong (teams don't need a queue)** → F1 is useful alone (review triage); we measure queue use in the
  trial and stop at F2 if it doesn't convert.

## 9. Success measures

- Trial teams with ≥ 2 syncing machines who turn on the landing queue.
- PRs landed automatically per team per week; how many were later reverted (target ≈ 0).
- Clashes repaired by the repair loop without a human.
- Trial → paid conversion for teams using F1/F2 vs. not.
