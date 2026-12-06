---
title: Lane planner
description: Before agents start, Lanekeeper reads your task list and says which tasks can run in parallel, which must wait, and what each lane should claim.
availability: In the CLI and the MCP server
---

Clashes are cheapest before anyone writes code. Give Lanekeeper the list of tasks you are about to hand to agents,
and it predicts what each task will change, runs the tasks that change the same code one after another, and tells
each lane what to claim so the others steer around it.

```
$ cat tasks.md
# Sprint

- Add a remember-me option to `login`
- Weekly report that calls login
- Make it faster

$ lk plan tasks.md
Wave 1: add-a-remember-me-option-to-login
Wave 2: weekly-report-that-calls-login
Wave 3: make-it-faster
weekly-report-that-calls-login waits for add-a-remember-me-option-to-login: both change ts:src/auth.ts#login
make-it-faster: Lanekeeper can't tell what it will change, so it runs last, on its own
add-a-remember-me-option-to-login claims ts:src/auth.ts#login (exclusive)
weekly-report-that-calls-login claims ts:src/auth.ts#login (exclusive)
```

`lk plan` without a file still shows the merge order of the lanes you already have. With a task list it plans the
lanes you are about to start.

## The task list

One task per heading, or per top-level list item. A single title heading at the top names the document, so the
headings or list items under it are the tasks. Each task gets an id from its title (`add-a-remember-me-option-to-login`),
and the lines under it are part of its text. A plan takes up to 50 tasks.

## How it predicts

Lanekeeper reads what each task names and looks it up in your code, on the base branch:

- **Files**: `src/report.ts`, `.env`, `package.json`.
- **Code**: functions, classes and types, written in backticks or shaped like code (`AuthService.login`,
  `parse_config`, `getPath()`). A name that matches up to three symbols counts.
- **Routes, environment variables and dependencies**: `/users/{id}/items`, `REDIS_URL`, `sqlmodel`. Their files are
  the prediction (a dependency's is its manifest).
- **Plain words** count only when they name exactly one symbol, so "get" or "run" can't claim half the repository.
- **History**: files that changed together with a file the task names, at least three times in the last 200
  commits. These are predicted but never claimed.

Every prediction carries its evidence. Nothing is guessed: a task that names nothing Lanekeeper can find is reported
as unknown, and it runs last, on its own, because nothing says it is safe to run alongside the others.

## Waves and claims

Two tasks overlap when what they will change covers the same thing: the same symbol, the same file, or a symbol and
its file. Tasks that change the same symbol never share a wave; the later one in your list waits. Tasks that only
share a file may run together, and their agents are told.

Each lane claims what its task names: exclusively for a symbol another task also changes, softly otherwise. Run
`lk plan tasks.md --claim <task id>` inside that task's worktree once its lane exists, and the claims are written for
that lane, with the task's title as the intent. A claim another lane already holds exclusively is refused, and the
command says by whom. The plan is made afresh each time, so the claims always come from the current code.

## For agents

An orchestrating agent can plan through the MCP server: `lanekeeper_plan` takes the task list as markdown and returns
the same plan, with the structured result for clients that use it. With `claim` set to a task id, it writes that
task's claims for the lane the MCP server runs in, like `lanekeeper_claim`, so call it from the task's own worktree.
For the merge order of lanes that already exist, use `lanekeeper_merge_plan`.

## How well it works

The planner is measured in `pnpm bench` on 33 scenarios taken from real open-source projects: each lane's work is
written as the ticket a developer would file, before the planner ever ran on it, and the plan is compared with what
the lanes actually changed. 94% of the overlaps it predicts are real (two lanes that change the same code, or that
clash), and it finds 63% of them. The bench fails if overlap precision drops below 80%. Precision comes first: a task
it can't place is run last rather than guessed.

Lanekeeper never calls a model to plan, and nothing about your tasks leaves your machine.
