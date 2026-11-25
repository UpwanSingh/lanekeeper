---
title: Privacy and data
description: What stays on your machine, what Team sync sends, and what we never collect.
---

Lanekeeper is built so your source code never has to leave your machine or your CI.

## On your machine

Everything Lanekeeper needs runs locally: the daemon reads your worktrees, parses them, and compares lanes. Its
state lives in `.git/lanekeeper` inside your repository (mode 700). The free product makes no network requests at
all, apart from the GitHub API calls the Action makes in your own workflow.

## What Team sync sends

Team sync is in development. When it ships (Team plan, off unless you turn it on), it will share lanes between
machines by sending:

- lane names, branch names and the base commit;
- symbol names and file paths, with content hashes and argument counts;
- clash records: rule, severity, confidence, lanes, files and line numbers;
- claims and their intent text.

It will never send source code, diffs, file contents, or your prompts. The one-line session intent is only shared if
you set `sync.shareIntents: true`. On Enterprise, `sync.hashedSymbols: true` replaces names and paths with keyed
hashes before they leave the machine.

## Telemetry

Off by default, and today nothing is sent even when it's on: `lk telemetry on|off` only records your choice. When
usage stats ship they will be the command, its duration, the Lanekeeper version and the OS, never paths, symbol
names or code, and only if you opted in.

## Contact

Questions about data: privacy@lanekeeper.dev. See also the [privacy policy](/privacy).
