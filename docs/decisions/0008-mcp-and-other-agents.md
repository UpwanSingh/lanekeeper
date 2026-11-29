# 0008 — MCP server, Cursor hooks and other agents

- Status: accepted
- Date: 2026-11-25
- Milestone: M7

## Context

PLAN.md §15 (MCP), §16 (other agents), §17 (`lk init`). Agents without Claude Code hooks still need the same
warnings. Docs read 2026-11-25: modelcontextprotocol/typescript-sdk README and `docs/server.md` (v1.x branch),
https://cursor.com/docs/agent/hooks, Cursor rules docs, and the Codex docs (developers.openai.com/codex/mcp now
redirects to learn.chatgpt.com/docs/extend/mcp; also the Codex config reference, AGENTS.md and hooks pages; long
pages were partly read through a summary, marked below).

## Contract (as documented)

- **MCP SDK** (`@modelcontextprotocol/sdk` 1.32.2; the v2 split packages are not released as stable):
  `McpServer` from `server/mcp.js`, `registerTool(name, { title, description, inputSchema: <zod raw shape> },
  handler)` returning `{ content: [{ type: "text", text }], structuredContent?, isError? }`;
  `registerResource(name, uri, metadata, read)`; `StdioServerTransport`. Arguments are validated against the
  zod shape before the handler runs; a failed validation comes back to the client as a tool error. Nothing but
  JSON-RPC may be written to stdout.
- **Cursor hooks:** `.cursor/hooks.json` = `{ "version": 1, "hooks": { "<event>": [{ command, matcher?, timeout?,
  failClosed? }] } }`; project hooks run from the project root. Every payload carries `conversation_id`,
  `generation_id`, `hook_event_name`, `cursor_version`, `workspace_roots`, `user_email`, `transcript_path`;
  tool events add `tool_name`, `tool_input`, `tool_use_id`, `cwd`.
  - `preToolUse` → `{ permission: "allow" | "deny", user_message?, agent_message? }`. **Invalid JSON or a reply
    that doesn't match the schema blocks the action**; crashes, timeouts and exit codes other than 2 fail open
    unless `failClosed`.
  - `postToolUse` → `{ additional_context? }` (injected after the tool result); `sessionStart` →
    `{ env?, additional_context? }`; `beforeSubmitPrompt` → `{ continue, user_message? }` (no context field);
    `sessionEnd` → nothing.
  - Matchers: `Write` for file writes. The `tool_input` shape of the Write tool is **not documented**.
- **Codex:** MCP servers are `[mcp_servers.<name>]` tables (`command`, `args`, `env`, `cwd`,
  `startup_timeout_sec` default 10, `tool_timeout_sec` default 60) in `~/.codex/config.toml`, or in a project
  `.codex/config.toml` that Codex loads only for trusted projects; `codex mcp add <name> -- <command> <args>`
  (from the summary). Codex reads `AGENTS.md` from the git root down to the working directory. Codex **does**
  document lifecycle hooks (`PreToolUse`, `PostToolUse`, `SessionStart`, … in `.codex/hooks.json` or `[hooks]` in
  config.toml, trusted per hook via `/hooks`), but the payload schema lives in generated files that weren't read,
  and Codex edits files with `apply_patch` (a patch, not a path + content).
- **Cursor rules:** `.cursor/rules/*.mdc` with frontmatter `description`, `globs`, `alwaysApply`; Cursor also
  reads `AGENTS.md`.

## Decision

- `lanekeeper mcp` runs an MCP stdio server with six tools (`lanekeeper_status`, `lanekeeper_check_change`,
  `lanekeeper_claim`, `lanekeeper_release`, `lanekeeper_clashes`, `lanekeeper_merge_plan`) and the
  `lanekeeper://status` resource. Each tool is a thin daemon call (auto-starting it); daemon failures come back
  as `isError` tool results, never crashes. Text for the model, `structuredContent` for clients that use it.
- `lanekeeper hook --agent cursor <event>` shares the Claude Code handlers; only payload parsing, edit
  extraction and output format differ (one adapter per agent in `packages/hooks/src/run.ts`).
  - Session id = `conversation_id`; `cwd` falls back to `workspace_roots[0]`.
  - Write input: path from `file_path` | `path` | `target_file` (relative paths resolve against `cwd`), content
    from `content` | `contents` | `file_text`, or `old_string`/`new_string`, or `edits[]`. Unrecognised input
    means no pre-edit check.
  - `preToolUse` always answers with JSON: `deny` (block mode + qualifying clash, reason in `agent_message`) or
    an explicit `allow` — including after errors and timeouts — because a non-JSON reply may block the edit.
    Warn-mode context has no field in Cursor's `preToolUse`, so it arrives with `postToolUse`.
  - `beforeSubmitPrompt` records the intent and answers `{ continue: true }`.
- `lk init` writes `.cursor/mcp.json`, `.cursor/hooks.json` (sessionStart, beforeSubmitPrompt, preToolUse and
  postToolUse on `Write`, sessionEnd), `.cursor/rules/lanekeeper.mdc`, an `AGENTS.md` block (Codex, Cursor,
  Copilot and others read it), `.mcp.json` for Claude Code, and `.github/copilot-instructions.md`.
  It never edits files outside the repository (no `~/.codex`, `~/.cursor`).
- Codex: MCP plus `AGENTS.md` for now. A Codex hook adapter needs the verified payload schema and an
  `apply_patch` parser; it is a follow-up, not built blind. Registering the MCP server is a user step
  (`SETUP.md`): the user config lives in their home directory, and a project `.codex/config.toml` only applies
  after the user trusts the project, so `lk init` doesn't write one.

## Consequences

- Verified: MCP tools end to end through the official SDK client over stdio (`packages/mcp/test`); Cursor
  adapter against the documented payloads with a real daemon (`packages/hooks/test/run.test.ts`) and through the
  built binary (cold start with daemon auto-start: 260 ms, reply `{"permission":"allow"}`).
- **Unverified:** no real Cursor session was run (Cursor isn't installed on the build machine). The Write tool's
  real `tool_input` field names, whether `Write` also matches edits, and whether an explicit `allow` changes
  Cursor's own approval behaviour are assumptions. If the field names differ, the pre-edit check is skipped and
  the post-edit check still runs whenever the path is found.
- `allow` is the one place Lanekeeper answers a permission question affirmatively; it is limited to Cursor's
  `Write` matcher, where the alternative (no JSON) risks blocking every edit.
