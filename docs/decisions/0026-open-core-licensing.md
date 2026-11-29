# 0026 — Licensing: open core

- Status: accepted
- Date: 2026-11-29

## Context

Every package said Apache-2.0, but the repository had no LICENSE file, so nothing was actually licensed and the
npm package shipped without the license text. The owner's direction: Lanekeeper is a product that earns money, so
not everything is open source.

## Decision

- **Open, Apache-2.0:** packages/protocol, rules, analysis, store, daemon, hooks, mcp, cli and action, plus bench.
  The npm package and the GitHub Action bundle are built only from these (checked: neither bundles
  `@lanekeeper/room` or `@lanekeeper/ui`), so everything a developer runs locally is open, as the website says.
- **Proprietary, all rights reserved, source available:** packages/room (the team-sync room, the paid feature),
  packages/ui, apps/cloud, apps/server (self-hosting is an Enterprise feature, PLAN §27), apps/dashboard and
  apps/web. Only these apps depend on room and ui.
- **Mechanics** (the GitLab `ee/` model): the root LICENSE is the unmodified Apache-2.0 text (so GitHub and other
  tooling detect it), and the root NOTICE (the Apache §4(d) convention) carries the copyright and names the
  proprietary directories; each of those carries its own commercial LICENSE and `"license": "UNLICENSED"` in its
  package.json. The npm package and the Action bundle ship LICENSE plus a NOTICE for the open code.

## Consequences

- room and ui said Apache-2.0 in public commits before this change; copies taken from those commits may be
  arguable. The change protects the code from now on.
- Moving the proprietary code into a private repository is a later, larger change (CI and release workflows).
