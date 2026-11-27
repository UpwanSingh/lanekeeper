---
title: Policies
description: Rules for what agents may touch, enforced in hooks, MCP and CI.
availability: Works in the CLI today; organization-wide policies are planned
---

A policy file, `.lanekeeper/policy.yml`, says which code agents may change and under what conditions. Commit it:
the daemon reads it from the repository when it starts.

```yaml
version: 1
rules:
  - id: no-agent-secrets
    match: { paths: ["**/.env*", "infra/secrets/**"] }
    agents: { kinds: ["claude-code", "cursor", "codex", "other"] }
    effect: deny
    message: "Agents may not edit secrets. Ask a human."
  - id: protect-migrations
    match: { paths: ["db/migrations/**"] }
    require: { claim: exclusive }
  - id: one-agent-on-auth
    match: { paths: ["src/auth/**"] }
    limit: { concurrentLanes: 1 }
  - id: combined-tests-before-merge
    ci: { requireCombinedCheck: true }
```

## Rules

Each rule has an `id` (lowercase, with dashes) and at least one of these clauses:

- `effect: deny | warn` — every matching edit is denied (or flagged), with `message` if you give one.
- `require: { claim: soft | exclusive }` — the lane must hold a claim covering the file, at least that strong.
  A claim on a glob that includes the file covers it, and so does a claim on a symbol in that file. When the
  rule matches a specific symbol, only a claim on that symbol counts. Without the claim the edit is denied
  (or flagged, if the rule also says `effect: warn`).
- `limit: { concurrentLanes: N }` — warns (or denies, with `effect: deny`) when more than N lanes, counting the one
  editing, change the matched area.
- `ci: { requireCombinedCheck: true }` — the [GitHub Action](/docs/github-action) fails a pull request when no
  `build-command` or `test-command` is configured, because a combined check can't run.

`match` takes `paths` (globs) and `symbols` (symbol-id globs such as `ts:src/routes.ts#*`); without `match` a rule
applies to every edit. `agents.kinds` limits it to some agents (`claude-code`, `cursor`, `codex`, `copilot`,
`devin`, `human`, `other`, or `*`).

## Where they apply

- **Hooks and MCP:** a `deny` blocks the edit even in warn mode (clashes only block in block mode); the agent
  sees the policy's message. Warnings are shown with the edit.
- **CI:** `ci.requireCombinedCheck` in the GitHub Action.
- **`lk policy test [file]`** lists the rules, reports a broken file, and with a path shows what an edit to it would
  trigger right now (`--agent <kind>` to check as another agent).

Every decision is recorded in the [audit log](/docs/audit) with the rules that fired.

## Good to know

- A policy file that doesn't parse enforces nothing, and says why in `lk policy test` and `lk daemon logs`, so a
  typo can't block every edit. Fix it and restart the daemon (`lk daemon stop`; the next command starts it).
- The daemon reads the policy when it starts; restart it after editing.
- Not yet: organization policies managed from the dashboard, and CODEOWNERS (`owners:` is accepted and ignored).
