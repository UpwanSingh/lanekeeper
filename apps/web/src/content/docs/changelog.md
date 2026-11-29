---
title: Changelog
description: "What changed in each Lanekeeper release: the CLI and daemon, agent hooks and the MCP server, the GitHub Action, and the team service."
---

## 0.2.0 (2026-11-29)

The first public release, on npm as `lanekeeper` (`npm i -g lanekeeper`). It contains everything listed below. (npm
never reuses a version number, and an earlier, removed package of the same name had used 0.1.0 to 0.1.9.) The single-file
binaries, the install script, Homebrew and the published GitHub Action follow with the first signed GitHub release.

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
