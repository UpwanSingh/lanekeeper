---
title: Changelog
description: "What changed in each Lanekeeper release: the CLI and daemon, agent hooks and the MCP server, the GitHub Action, and the team service."
---

## 0.3.0 (unreleased)

- GitHub Action: checks each pull request against the other open ones, builds risky pairs together (R10), one
  sticky comment, a check run with annotations, a merge order.

## 0.2.0 (unreleased)

- MCP server (`lanekeeper mcp`) with six tools for Cursor, Codex and other MCP clients.
- `lk init` and `lk uninstall`: config, hooks, MCP and agent instructions in one step, fully reversible.
- Cursor hooks (`lanekeeper hook --agent cursor`).

## 0.1.0 (unreleased)

- The local core: git layer, parsing for 12 languages, change model, rules R1–R9, merge planner, daemon and `lk` CLI.
- Claude Code hooks and plugin.
- Bench suite with accuracy gates.
