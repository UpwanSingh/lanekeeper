---
title: Cost tracking
description: Estimated model cost per session, lane, agent, day and model.
availability: Claude Code sessions, in the CLI today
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
the source of truth.

## Not yet

Other agents (an MCP tool to report usage, OpenTelemetry import), rates you can override in config, rollups by
developer and repository across a team, and budget alerts.
