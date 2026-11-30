# 0030 — Codex hooks

- Status: accepted
- Date: 2026-11-30
- Follows: ADR 0008 (agent integrations; the Codex hook adapter was left for later)

## Context

Codex documents lifecycle hooks (learn.chatgpt.com/docs/hooks, read 2026-11-30): `.codex/hooks.json` in a trusted
project (or `~/.codex/hooks.json`, `[hooks]` in `config.toml`), the same layout as Claude Code's (event → matcher
group → `{ type: "command", command, timeout }`), and the same payload fields (`session_id`, `cwd`,
`hook_event_name`, `tool_name`, `tool_input`, `transcript_path` which may be null). Replies use the same
`hookSpecificOutput` shape: `permissionDecision: "deny"` with a reason blocks a `PreToolUse`, and
`additionalContext` reaches the model on `SessionStart`, `UserPromptSubmit`, `PreToolUse` and `PostToolUse`.
Plain text is invalid for `Stop`; `SessionEnd` hooks may take at most 3 s. Codex runs a project hook only after the
user reviews and trusts it (`/hooks`), and again after it changes.

The difference is edits: Codex changes files with one `apply_patch` tool call whose `tool_input.command` is the
patch text, in the format `codex-rs/apply-patch/src/parser.rs` defines (`*** Begin Patch`, `*** Add File:`,
`*** Update File:` with `@@` chunks of ` `/`-`/`+` lines, `*** Delete File:`, `*** Move to:`, `*** End Patch`). One
patch can touch several files.

## Decision

- `lanekeeper hook --agent codex <event>`: Claude Code's payload and replies, with `transcript_path` nullable, and
  file changes read from the patch (`packages/hooks/src/patch.ts`). An added file is a whole-content write; each
  update chunk is a string replacement (context plus removed lines become context plus added lines). Chunks with
  nothing to anchor them (additions with no context), moves and deletes are left out: the hook says nothing about
  them rather than guess (fail open, precision over recall).
- A tool call may now carry several edits. Before the edit each file is checked in order and the first block wins;
  warn-mode context from several files is joined. After the edit each file is recorded and new clashes reported
  once. Claude Code and Cursor still send one edit per call.
- `lk init` writes `.codex/hooks.json` (SessionStart, UserPromptSubmit, PreToolUse and PostToolUse on
  `^apply_patch$`, Stop, SessionEnd with a 3 s timeout), each command ending `2>/dev/null || true`, so the hooks
  signal only through JSON on stdout and never fail a Codex turn. `lk uninstall` removes them. Init tells the user to
  trust them with `/hooks`. Nothing is written outside the repository.

## Consequences

- Codex gets the same pre-edit warnings and blocks as Claude Code, once the hooks are trusted.
- A patch that moves or deletes a file isn't checked before it runs; the change still reaches the daemon through its
  file watcher, and R3 (a removed symbol another lane uses) reports it after.
- Codex documents that tool hooks are "a useful guardrail, not a complete enforcement boundary": some tool paths skip
  hooks, and the CI check (the Action) remains the backstop.
