---
title: Changelog
description: "What changed in each Lanekeeper release: the CLI and daemon, agent hooks and the MCP server, the GitHub Action, and the team service."
---

## 0.4.0 (2026-12-01)

- **Blast-radius triage.** Every lane and pull request gets a tier: contained, coordinated or needs a human, from
  what it changes that other code can feel (exported APIs with their uses on main and in other lanes, migrations,
  dependencies, clashes), and only "contained" when every file was fully analyzed. See [Triage](/docs/triage).
  - `lk triage` and the MCP tool `lanekeeper_triage` show it for your lane.
  - The GitHub Action adds it to its pull request comment and to the team dashboard, sets the `triage-tier` output,
    and can fail the job with the new `fail-on-triage` input (off by default).
- R4 no longer reports two lanes, on one machine or across a team, that end with the same file.
- Windows: two commands starting the daemon at the same moment no longer fail, and a restart waits out the old
  daemon's lock file.

## 0.3.0 (2026-11-30)

- Codex hooks: `lk init` writes `.codex/hooks.json`, and Lanekeeper checks each `apply_patch` edit before Codex
  writes it (every file in the patch), briefs sessions, and reports new clashes after the edit. Codex runs them once
  you trust them with `/hooks`.
- Fewer false warnings: R6 no longer warns when a type, interface or class only gains members declared optional
  (code built against the old shape still compiles). A plain new field still warns.
- Self-hosted server: an offline Ed25519 license sets its seats (people in at least one organization); without one
  it runs as a three-person evaluation. See [Self-hosting](/docs/self-host#license).

## 0.2.2 (2026-11-30)

- The MCP server is listed in the official [MCP Registry](https://registry.modelcontextprotocol.io) as
  `io.github.UpwanSingh/lanekeeper` (the npm package now names that entry), published by the release workflow.
- The Claude Code plugin carries the release's version and an icon. No change to the CLI, daemon, hooks or Action.

## 0.2.1 (2026-11-30)

- The npm package now includes the README, the Apache-2.0 LICENSE and the NOTICE; 0.2.0 on npm was published without
  them. No change to the CLI, daemon, hooks or Action.
- The first release published to npm by the release workflow itself, with
  [npm provenance](https://docs.npmjs.com/generating-provenance-statements) linking the package to the commit and
  workflow run that built it.

## 0.2.0 (2026-11-29)

The first public release. It contains everything listed below and ships as:

- the npm package `lanekeeper` (`npm i -g lanekeeper`);
- single-file binaries for macOS (arm64, x64), Linux (x64, arm64) and Windows (x64) on the
  [GitHub release](https://github.com/UpwanSingh/lanekeeper/releases/tag/v0.2.0), with `SHA256SUMS` signed keylessly
  by the release workflow, and the install script that checks them (`curl -fsSL https://lanekeeper.dev/install | sh`);
- Homebrew (`brew install upwansingh/tap/lanekeeper`);
- the GitHub Action, `UpwanSingh/lanekeeper-action@v1`.

(npm never reuses a version number, and an earlier, removed package of the same name had used 0.1.0 to 0.1.9.)

### The GitHub Action

- GitHub Action: checks each pull request against the other open ones, builds risky pairs together (R10), one
  sticky comment, a check run with annotations, a merge order.

### MCP and other agents

- MCP server (`lanekeeper mcp`) with six tools for Cursor, Codex and other MCP clients.
- `lk init` and `lk uninstall`: config, hooks, MCP and agent instructions in one step, fully reversible.
- Cursor hooks (`lanekeeper hook --agent cursor`).

### The local core and Claude Code

- The local core: git layer, parsing for 12 languages, change model, rules R1–R9, merge planner, daemon and `lk` CLI.
- Claude Code hooks and plugin.
- Bench suite with accuracy gates.
