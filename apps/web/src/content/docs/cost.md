---
title: Cost tracking
description: Estimated model cost per session, lane, agent, day and model.
availability: In the CLI today
---

Lanekeeper reads the token usage Claude Code records in each session's transcript and turns it into an estimated
cost. It happens on your machine; nothing about it is sent anywhere.

## How it works

When a Claude Code turn ends (the `Stop` hook) and when a session ends, the daemon reads the new part of that
session's transcript and adds up input, output, cache-read and cache-write tokens per model. It remembers how far
it has read, so a hook that fires twice never counts twice, and a transcript resumed in a new session isn't counted
again.

```sh
lk usage                 # by model
lk usage --by agent      # or lane, day, session
lk usage --json
```

## Estimates, not a bill

Costs come from a table of per-model rates in US dollars per million tokens (`packages/rules/pricing.json`). The
rates there are **placeholders** until you set them to what your plan actually costs; your provider's invoice is
the source of truth. Set your own rates in `.lanekeeper/config.yml`, by model id or id prefix:

```yaml
cost:
  pricing:
    claude-sonnet-5-5: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }
    gpt-5: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 }
```

They apply to usage recorded from then on.

## Other agents

Agents whose transcripts Lanekeeper can't read can report their own usage through the MCP tool
`lanekeeper_report_usage` (`model`, `inputTokens`, `outputTokens`, optional `cacheRead`, `cacheWrite`,
`sessionId`). It's off until the repository opts in, so an agent can't add to the numbers unasked:

```yaml
cost:
  acceptReportedUsage: true
```

Or import a file: a Claude Code transcript, or one JSON object per line in the same shape as the MCP tool.

```sh
lk usage import usage.jsonl --session codex-tuesday
```

## Not yet

OpenTelemetry import, rollups by developer and repository across a team, and budget alerts.
