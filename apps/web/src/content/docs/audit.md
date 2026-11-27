---
title: Audit log
description: A tamper-evident record of what agents did, checked and were told.
availability: Local log in the CLI today; the team-wide log is planned
---

Every Lanekeeper daemon keeps an append-only log of what happened in the repository on that machine. Each event
is chained to the one before it: its hash covers the previous hash and the event itself (SHA-256 over canonical
JSON). So an edited, removed or reordered event breaks the chain from that point on.

## What's recorded

- `session.start`, `session.end` — an agent session in a lane.
- `edit.checked` — an edit was checked before it happened: the decision (allow, warn, deny), the clashes it would
  introduce (ids, rules, severities), and the policy rules that fired. Never the edit's content.
- `claim.create`, `claim.release`, `claim.conflict`, `claim.revoked` — claims and refused claims.
- `clash.open`, `clash.resolve`, `clash.ack`, `clash.suppress` — clashes appearing, going away, or being
  acknowledged or suppressed.

## Commands

```sh
lk audit verify                       # recompute the chain; exit 1 at the first broken link
lk audit export > audit.jsonl         # every event, one JSON object per line
lk audit export --format csv          # CSV for spreadsheets
lk audit export --after 1200          # only events after sequence number 1200
```

The log lives in the repository's Git directory (`.git/lanekeeper/`), next to the rest of the daemon's state.

## Not yet

A team-wide log in the cloud (chained per organization, exported daily), retention settings, and a verification
badge in the dashboard.
