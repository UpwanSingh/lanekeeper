---
title: MCP, Cursor and Codex
description: The Lanekeeper MCP server for agents without Claude Code hooks, and Cursor's hooks.
---

`lanekeeper mcp` runs a [Model Context Protocol](https://modelcontextprotocol.io) server over stdio. Any agent that
speaks MCP can ask Lanekeeper before it changes shared code. `lk init` registers it for Claude Code
(`.mcp.json`) and Cursor (`.cursor/mcp.json`). It is listed in the official
[MCP Registry](https://registry.modelcontextprotocol.io) as `io.github.UpwanSingh/lanekeeper`, backed by the npm
package `lanekeeper`.

## Tools

| Tool | Input | Returns |
|---|---|---|
| `lanekeeper_status` | none | Lanes, the agents in them and what they're doing, open clashes, claims. |
| `lanekeeper_check_change` | `file`, optional `symbol`, optional `newContent` | With `newContent`: the clashes that change would create. Without: what other lanes are doing to the file or symbol. |
| `lanekeeper_claim` | `target`, `intent`, optional `exclusive`, `ttlMinutes` | The claim, or who holds an overlapping exclusive claim. |
| `lanekeeper_release` | optional `claimId` | How many claims were released. |
| `lanekeeper_clashes` | optional `severity`, `refresh` | Open clashes with this lane, each with what to do. |
| `lanekeeper_merge_plan` | none | The suggested merge order and why. |
| `lanekeeper_plan` | `tasks` (markdown), optional `claim` | For a task list before agents start: waves, overlaps and claims ([lane planner](/docs/plan)); with `claim`, writes that task's claims for this lane. |
| `lanekeeper_repair` | optional `clashId` | When another change breaks an API this lane uses: what changed and which of this lane's lines to update ([repair](/docs/repair)). |
| `lanekeeper_repair_check` | `clashId`, optional `build` | Whether the clash is gone and nothing new clashes after the fix; with `build`, also the build and test commands. |
| `lanekeeper_triage` | none | This lane's [blast radius](/docs/triage): the APIs it changes that other code uses, its special changes and clashes, and its tier. Other lanes' paths are given as counts. |
| `lanekeeper_report_usage` | `model`, `inputTokens`, `outputTokens`, optional `cacheRead`, `cacheWrite`, `sessionId` | Records the usage and its estimated cost, if the repository set `cost.acceptReportedUsage` ([cost tracking](/docs/cost)). |

The resource `lanekeeper://status` has the same content as `lanekeeper_status`. Every tool answers in plain text
for the model and as structured data for clients that use it. If the daemon can't be reached the tool returns an
error result; it never crashes the server.

## Cursor

Cursor gets three things from `lk init`:

- the MCP server, started in the project folder (`lanekeeper mcp -C ${workspaceFolder}`);
- hooks in `.cursor/hooks.json` for session start, prompts, writes and session end;
- a rule in `.cursor/rules/lanekeeper.mdc` telling the agent when to call the tools.

In block mode Cursor's write is denied with the clash as the reason. In warn mode the clash is added after the write
(Cursor has no field for context before a write). Cursor's hook payload for writes is not fully documented;
Lanekeeper reads the path and content from the field names Cursor uses and checks nothing when it can't find them.

## Codex

`lk init` writes Codex hooks to `.codex/hooks.json`. Codex runs project hooks only after you trust them: open Codex
in the repository and run `/hooks` once. From then on, Lanekeeper briefs each session, and checks every
`apply_patch` edit before Codex writes it. Each file in the patch is checked; in block mode, a patch that would break
another lane is refused with the reason, and in warn mode Codex gets the clash as context. After the patch, any new
clash is reported. Codex also reads the section `lk init` adds to `AGENTS.md`.

Register the MCP server once per machine:

```sh
codex mcp add lanekeeper -- lanekeeper mcp --agent codex
```

or in `~/.codex/config.toml`:

```toml
[mcp_servers.lanekeeper]
command = "lanekeeper"
args = ["mcp", "--agent", "codex"]
```

`--agent codex` registers Codex in its lane, so other agents see who is working there and policy rules scoped to
`kinds: [codex]` apply to its checks. Without it, a client that calls itself Codex is still recognized.
