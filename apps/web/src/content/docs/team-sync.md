---
title: Team sync
description: Lanes on different machines see each other live, with a shared dashboard and Slack alerts.
availability: Team plan, in development
---

Team sync isn't available yet. This page describes how it will work; it will be updated when it ships.

Today every developer's daemon sees the lanes on their own machine. With Team sync, each daemon also connects to
your team's room, so a lane on a colleague's laptop clashes with yours exactly like a second local worktree would.

- **What is shared:** lanes, the names and hashes of the symbols they changed, the new uses they add (symbol, file,
  line), claims and clashes. Never source code, diffs or prompts. See [Privacy and data](/docs/privacy).
- **Claims across machines:** exclusive claims are arbitrated by the room, so two people can't hold overlapping
  exclusive claims.
- **Offline first:** changes queue on your machine and sync when you reconnect. Local warnings never wait for the
  network.
- **Turning it on:** `lk login`, then `sync.enabled: true` in `.lanekeeper/config.yml`.
