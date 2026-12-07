# 0036 — Teammates' pushed branches as lanes (free)

Status: accepted (2026-12-07)

## Context

Without team sync, the daemon compares only the lanes on this machine. Yet most repositories already hold the
other half of the picture: teammates' pushed branches, fetched as remote-tracking refs (`refs/remotes/*`) by the
developer's own `git fetch`, their editor or their agent. A teammate's open branch that changes `login()` while a
local agent edits a caller of `login()` is the same clash as two local worktrees, found days earlier than the pull
request check would find it.

This is also the clearest way for a free user to meet what Team adds: pushed work is seen; Team sync sees
teammates' agents **before** they push, live.

## Decision

The daemon treats recent pushed branches as read-only lanes, on every plan.

- **Which branches.** Remote-tracking refs from `git for-each-ref refs/remotes`, newest commit first, skipping:
  `*/HEAD`; the base branch; a branch a local lane has checked out (same short name); a branch a team-sync lane
  already reports (same branch name); tips already merged into the base; tips older than 14 days. At most 10.
- **What is computed.** Each tip's change set against its merge base with the base, with the same
  `computeCommitChangeSet` the Action uses for pull requests (cached per commit, so an unchanged branch costs
  nothing). The rules, confidences and severities are unchanged; like other machines' lanes, only clashes
  involving a local lane are kept.
- **When.** Every 30 seconds (remote refs only move on a fetch or a push) the daemon reads the refs with one
  `for-each-ref`, outside its serial queue, and compares a fingerprint (the refs, the base commit, local branches).
  Only a change enters the queue to pick branches (at most 30 merge-base checks) and refresh. Nothing runs in a hook:
  hooks read the stored clashes, so the < 100 ms budget is untouched.
- **Naming.** Lane id `pushed:<ref>`, label `<ref> (pushed by <author>)`, from git's own commit metadata. Nothing
  leaves the machine and nothing is fetched: the daemon never runs `git fetch` (offline-first, no network).
- **Telling people about Team.** `lk status` lists the pushed branches it compared and, when team sync is off,
  one line saying Team sync shows teammates' work before it is pushed. Hook messages and MCP answers carry no such
  line: agents read those, and an advertisement in an agent's context is noise.
- **Off switch.** `pushedBranches: false` in `.lanekeeper/config.yml`.

## Consequences

- Free users get cross-developer clash detection for pushed work, with no account.
- A branch someone abandoned can clash until it is 14 days old, deleted, or merged. The label says it is pushed
  work and whose, so it reads as information about another person's branch, not an order.
- CPU: one `for-each-ref` every 30 s; at most 30 merge-base checks and 10 change sets (each cached per commit) per
  fingerprint change.
