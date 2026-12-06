# 0035 — Budgets that act: spending caps as policy rules, checked on every edit

- Status: accepted
- Date: 2026-12-06

## Context

PLAN-V3 F5 (M19) asks for cost budgets that do something, not only a report: per agent, session and day limits
that warn the agent through its hook, and possibly hold an over-budget lane out of the landing queue. The daemon
already records token usage and estimated cost per session (ADR 0013: transcripts, reported usage, imports, priced
from the dated built-in list with `cost.pricing` overrides), and policy rules already reach the agent through the
hooks and MCP with `warn` and `deny`.

## Decision

- A budget is a policy rule clause: `budget: { session?, laneDay?, agentDay? }`, in USD, at least one cap. It can
  sit in `.lanekeeper/policy.yml` or in the organization policy, and `agents.kinds` scopes it like any rule.
  `match` doesn't apply: a budget is about spending, not paths, so budget rules never match an edit by path.
- `evaluateSpend(policy, { agentKind, spent })` in `packages/rules` (pure): one decision per rule whose cap is
  exceeded, checked session, then lane, then agent kind, so a rule reports the narrowest cap that was crossed.
  The effect is `warn` unless the rule says `effect: deny`; the message names what was spent and the cap, unless
  the rule gives its own.
- The daemon adds those decisions to the policy decisions of every checked edit, so hooks and MCP show a warning,
  or block the edit for a `deny` rule, exactly as they do for other rules, and the audit log records which rule
  fired. Spending comes from the local usage table: the session's total, and today's (UTC day, as
  `lk usage --by day` groups it) total for the lane and for the agent kind across the repository's sessions. The
  sum is one indexed aggregate (store schema v4 adds an index on usage by session), and only runs when a budget rule
  exists.
- Usage lands when an agent's turn ends (Stop/SessionEnd), so a cap is noticed on the first edit after it is
  crossed, not mid-turn. Imported usage (`lk usage import`) is dated when it is imported and counts toward today.

## Deferred

- **Holding a lane out of the landing queue.** The queue runs in CI (ADR 0032), which sees pull requests, not the
  developers' local spending; team sync rolls usage up per day and model, not per lane. Pausing queue entry would
  need per-lane spend in the cloud and a way to tie a pull request to the lanes that produced it. We'll add it if
  trial teams ask; until then a `deny` budget stops the spending at the source.
- **Monthly and per-developer caps.** The day is the unit the usage rollups already have.

## Plan note

PLAN-V3 lists budgets under Enterprise. The check runs in the open engine, like every other policy rule, because
it reads only local data and gating a local rule would mean the daemon asking a server for permission, against the
offline-first principle. What a team pays for is setting budgets once for every machine through the organization
policy, and the cost rollups on the dashboard.
