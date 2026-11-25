---
title: Policies
description: Rules for what agents may touch, enforced in hooks, MCP and CI.
availability: Enterprise, in development
---

Policies aren't available yet. This page describes how they will work.

A policy file, `.lanekeeper/policy.yml`, says which code agents may change and under what conditions. Organization
policies from the dashboard take precedence over the repository's.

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
```

The same evaluator runs in the hooks (an edit is denied with the policy's message), the MCP server, and the GitHub
Action. Every decision goes to the [audit log](/docs/audit).
