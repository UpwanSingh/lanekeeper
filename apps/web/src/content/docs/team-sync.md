---
title: Team sync
description: Lanes on different machines see each other live, with a shared dashboard and Slack alerts.
availability: Team plan, not hosted yet
---

Team sync is built but the hosted service isn't running yet. This page describes how it works; you can run the
service yourself for testing (`pnpm --filter @lanekeeper/cloud dev`).

Today every developer's daemon sees the lanes on their own machine. With Team sync, each daemon also connects to
your team's room, so a lane on a colleague's laptop clashes with yours exactly like a second local worktree would.

## Turning it on

```sh
lk login                     # confirm the code in the browser
lk sync on --org acme        # link this repository to your team
```

`lk sync on` links the repository on this machine and sets `sync.enabled: true` in `.lanekeeper/config.yml` if
the file doesn't say otherwise; commit that so teammates sync too. `lk sync status` shows the connection, and
`lk sync off` unlinks this machine. The token is stored in `~/.lanekeeper/credentials.json`, readable only by you.

## What happens

- **Lanes everywhere:** `lk status` lists the lanes on other machines, and clashes with them reach your agents
  through the same hooks and MCP tools as local ones.
- **Claims across machines:** exclusive claims are granted by the room, so two people can't hold overlapping
  exclusive claims.
- **Offline first:** changes queue on your machine and are sent, in order, when you reconnect. Local warnings never
  wait for the network.

## What is shared

Lanes (name, branch, base), the symbols each lane changed with their hashes and argument counts, the new uses it
adds (symbol, file, line), claims and clashes. Never source code, diffs, signature text or prompts; each session's
one-line intent only with `sync.shareIntents: true`. See [Privacy and data](/docs/privacy).
