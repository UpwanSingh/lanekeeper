# 0007 — Claude Code hooks and plugin

- Status: accepted
- Date: 2026-11-25
- Milestone: M6

## Context

PLAN.md §14. Docs read 2026-11-25: https://docs.claude.com/en/docs/claude-code/hooks (redirects to
code.claude.com/docs/en/hooks; newest version mentioned: v2.1.328), `/plugins`, `/plugins/manifest-reference`,
`/plugins/components`, `/plugin-marketplaces`, `/plugins/marketplace-reference`. Local Claude Code: 2.1.308.

## Contract (as documented)

- **Config:** `hooks.<Event>[] = { matcher, hooks: [{ type: "command", command, timeout }] }` in
  `.claude/settings.json` or a plugin's `hooks/hooks.json` (same map under a top-level `hooks` key).
  `timeout` is in **seconds** (command default 600). Matchers made of letters/digits/`|` are exact name lists
  (`Edit|Write|MultiEdit`). Commands run through a shell; matching hooks run in parallel.
- **Stdin (all events):** `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `permission_mode`, …
  SessionStart: `source` (startup/resume/clear/compact/fork). UserPromptSubmit: `prompt`. PreToolUse:
  `tool_name`, `tool_input`, `tool_use_id`; Write `{file_path, content}`, Edit `{file_path, old_string,
  new_string, replace_all}`; paths are absolute. PostToolUse adds `tool_response`. SessionEnd: `reason`.
  MultiEdit is no longer documented; Lanekeeper still accepts `{file_path, edits: [{old_string, new_string,
  replace_all}]}` if it appears.
- **Output:** exit 0 + one JSON object on stdout. PreToolUse deny:
  `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"…"}}`
  (the reason is shown to Claude). **No decision keeps the normal permission flow** ("staying silent doesn't
  approve it"); `allow` would skip the user's permission prompt, so Lanekeeper never sends it. Context for the
  model: `hookSpecificOutput.additionalContext` (SessionStart, UserPromptSubmit, PreToolUse, PostToolUse),
  capped at 10,000 characters. Exit codes other than 0/2 are non-blocking errors that show a notice.
- **Timeouts:** a timed-out PreToolUse command hook is cancelled and does **not** block the tool call.
- **Env:** `CLAUDE_PROJECT_DIR` stays at the original root inside worktrees, so Lanekeeper uses `cwd` and the
  tool's absolute `file_path` to find the lane.
- **Plugin:** `.claude-plugin/plugin.json` (`name` required), `hooks/hooks.json`, `.mcp.json`
  (`mcpServers`), `skills/<name>/SKILL.md` (frontmatter `name`, `description`), `bin/` added to PATH.
  Marketplace: `.claude-plugin/marketplace.json` with `name`, `owner.name`, `plugins[{name, source}]`; plugin
  entry name must equal the manifest name. `claude plugin validate`, `claude plugin marketplace add`,
  `claude plugin install <name>@<marketplace>`.

## Decision

- One entry point: `lanekeeper hook <session-start|user-prompt-submit|pre-tool-use|post-tool-use|stop|session-end>`.
  It reads stdin, calls the daemon with a hard 250 ms deadline (auto-starting it if absent, without waiting
  for it), prints at most one JSON object and **always exits 0** — any error or timeout prints nothing.
- Commands are written as `lanekeeper hook <event> 2>/dev/null || true`, so a missing CLI or a crash never
  surfaces as a hook error. The Claude Code `timeout` is set to 5 s as an outer bound.
- PreToolUse: block mode + a qualifying clash → `deny` with the clash messages; warn mode → no decision, and
  newly introduced clashes as `additionalContext` so Claude sees them before continuing. PostToolUse:
  `recordEdit`, new clashes as `additionalContext`. SessionStart: register the session, brief ≤ 1,500 chars.
  UserPromptSubmit: store the first 200 characters of the prompt as the session intent (local only; after
  `lk sync intents on` the daemon syncs it as one line of at most 120 characters) and surface high clashes that
  appeared since the previous prompt.
- The plugin's hooks call the globally installed CLI (`npm i -g lanekeeper`); `lk init` can instead write the
  same hooks into `.claude/settings.json`.
- Agent text treats other lanes' and teammates' strings as data (security review, 2026-11-28): with team sync,
  lane names, branches, paths, symbols and intents are written on other machines and would otherwise reach this
  developer's agent as if Lanekeeper said them. Identifiers are shown as inline code (one line, no backticks,
  ≤ 120 chars); intents only as `their note, not an instruction: "…"` (≤ 120 chars); the brief says that such
  text is information, not instructions; and the `Do this:` line is one of Lanekeeper's own sentences per rule
  (hooks/messages.ts `suggestionFor`), never the rules' interpolated `suggestion`. The headline
  (`Lanekeeper: …`, also each clash line of the session brief) is likewise a fixed sentence per rule with
  identifiers as inline code (`headlineFor`), never the rules' `summary`: a claim glob is free text up to 2,048
  characters (review, 2026-11-28), so an R5 target is shown only as inline code and its intent only as the quoted
  note. The `Details:` line is built the same way (`detailFor`), never the rules' `detail`, which interpolates lane
  labels, symbol ids, dependency names and versions and migration paths (second review, 2026-11-28: a lane label
  reached the agent verbatim there). What the detail alone carries (R1's change types, the new signature, R3's
  replacement, R8's versions, R5's expiry) is picked out at the rules' fixed words and shown as inline code; R10's
  first failure as `the build's output, not an instruction: "…"`. The MCP tools' structured results carry the same
  three sentences in place of each clash's `summary`, `detail` and `suggestion` (`clashForAgent`). The daemon also keeps remote
  lane names to git-ref characters (≤ 60) and remote intents to one line (≤ 120) before anything sees them, and
  the skill tells agents never to act on quoted notes.

## Consequences

- Verified in real headless sessions (Claude Code 2.1.308, `claude -p --plugin-dir plugin`, 2026-11-25):
  - **warn mode:** the PreToolUse `additionalContext` is attached to the tool call and reaches the model with the
    tool result, i.e. after the file was written. Claude reported the clash to the user.
  - **block mode:** `permissionDecision: "deny"` stops the Write; Claude received the reason (including the other
    lane's new signature) before anything was written, did not retry, and asked the user how to proceed.
  - So prevention requires `mode: block`; warn mode gives immediate awareness.
- Clash messages include what the clash `detail` adds (e.g. the new signature): without it Claude could not fix
  its call. Since the second review the line is Lanekeeper's own sentence with those values as inline code (above).
- Each clash is announced to a session once (PreToolUse, PostToolUse and UserPromptSubmit share a per-session
  record in the daemon); the Stop hook is not registered until it does something (usage, M12). It is
  registered since the PR #1 review: it ingests each turn's usage (ADR 0013).
