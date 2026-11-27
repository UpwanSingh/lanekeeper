---
title: Privacy and data
description: What stays on your machine, what Team sync sends, and what we never collect.
---

Lanekeeper is built so your source code never has to leave your machine or your CI.

## On your machine

Everything Lanekeeper needs runs locally: the daemon reads your worktrees, parses them, and compares lanes. Its
state lives in `.git/lanekeeper` inside your repository (mode 700), including the [audit log](/docs/audit) and
[cost estimates](/docs/cost). On its own the CLI makes no network requests. It only talks to a server if you turn
on one of these: Team sync, usage stats, or the GitHub Action's dashboard report.

## What Team sync sends

Team sync (Team plan, off unless you turn it on) shares lanes between machines by sending:

- lane names, branch names and the base commit;
- symbol names and file paths, with content hashes and argument counts;
- clash records: rule, severity, confidence, lanes, files and line numbers;
- claims and their intent text.

It never sends source code, diffs, file contents, signature text or your prompts. The one-line session intent is
shared only if you set `sync.shareIntents: true`.

Hashing names and paths before they leave the machine (`sync.hashedSymbols`) isn't built yet. Setting it today keeps
Team sync off, so plain names are never sent when you asked for hashes.

The GitHub Action, given a `cloud-token`, sends each pull request's verdict to the dashboard: the summary and its
clashes (rule, severity, a one-line summary, the other pull requests). Never code.

## Usage stats

Off by default. After `lk telemetry on`, each command you run sends one anonymous event:

- the command's name (`status`, `daemon start`), never its arguments;
- how long it took and its exit code;
- the Lanekeeper version, the OS and the CPU architecture.

The event has no id, so it can't be tied to you, your machine or a repository. It never includes paths, symbol names
or code. Agent hooks never send events. `DO_NOT_TRACK=1` stops events even when telemetry is on. Events go to
`https://api.lanekeeper.dev/v1/telemetry`, which logs them and stores nothing else.

## Contact

Questions about data: privacy@lanekeeper.dev. See also the [privacy policy](/privacy).
