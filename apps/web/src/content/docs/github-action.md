---
title: GitHub Action
description: Check each pull request against the other open ones, build risky pairs together, get a merge order, and run a landing queue.
---

The Action runs in your own workflow; your code never leaves it. `lk init --ci` adds this file:

```yaml
# .github/workflows/lanekeeper.yml
name: Lanekeeper

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  push:
    branches: [main, master]

concurrency:
  group: lanekeeper-${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: true

permissions:
  contents: read
  pull-requests: write
  issues: write
  checks: write

jobs:
  lanekeeper:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
        with:
          fetch-depth: 0
      - uses: UpwanSingh/lanekeeper-action@v1
```

## What it does on a pull request

1. Lists the other open pull requests into the same base branch, the 50 most recently updated (drafts only with
   `include-drafts`).
2. Fetches their heads and works out each one's changes from its merge base.
3. Runs the rules between this pull request and each other one, using `git merge-tree` to confirm real text
   conflicts. Claims (R5) live on developers' machines, so they aren't checked here.
4. If you set `build-command` or `test-command`, builds and tests the riskiest pairs together on top of the base
   branch. A pair is reported (R10) only when it fails together while each pull request passes on its own.
5. Works out the pull request's [blast radius](/docs/triage): which APIs it changes that other code uses, on the
   base branch and in the other open pull requests, its migrations, routes, environment and dependency changes, and
   whether it is contained, coordinated or needs a human.
6. Posts one comment that it edits in place, adds a check run named "Lanekeeper" with annotations on the lines
   involved, and writes the job summary.

On a push to the base branch it re-checks the open pull requests and edits a comment only when the result changed.

## Inputs

| Input | Default | Description |
|---|---|---|
| `token` | `github.token` | Token for pull requests, comments and check runs. |
| `mode` | `both` | `comment`, `check`, or `both`. |
| `build-command` | none | Builds the project, including the dependency install, in a temporary checkout. |
| `test-command` | none | Tests the project after the build. |
| `max-pairs` | `6` | Most pairs to build and test together, riskiest first. |
| `fail-on` | `high` | Fail the job on `high` clashes, on `warn` too, or `never`. |
| `fail-on-triage` | `never` | Fail the job, and the check run, when the pull request's blast radius is `needs_human`, or `coordinated` or above, or `never`. Separate from `fail-on`, which only looks at clashes. |
| `include-drafts` | `false` | Compare against draft pull requests too. |
| `command-timeout-minutes` | `20` | Time limit for each build or test command. |
| `config` | `.lanekeeper/config.yml` | Path to the config file. |

Outputs: `verdict` (`safe`, `coordinate`, `breaks`), `clashes` (a count), `state` (a fingerprint of the result) and
`triage-tier` (`contained`, `coordinated`, `needs_human`, or `none` when triage couldn't run).

## Landing queue (`mode: land`)

With `mode: land` the Action runs a landing queue: label a pull request `lanekeeper:land` and Lanekeeper lands it
for you, in the order the merge plan says is safe. Each pull request is merged onto the base branch as it is at that
moment and built and tested there before it merges, so what lands is exactly what was checked. The queue's state is
kept on your Lanekeeper team server (Team plan), so it needs `cloud-token` and `cloud-api-url`. Without them the run
writes a notice and lands nothing. The queue runs as its own workflow:

```yaml
# .github/workflows/lanekeeper-land.yml
name: Lanekeeper landing queue

on:
  pull_request:
    types: [labeled, unlabeled]
  pull_request_review:
    types: [submitted]
  push:
    branches: [main]
  schedule:
    - cron: "*/10 * * * *"

concurrency:
  group: lanekeeper-land-${{ github.event.pull_request.base.ref || github.ref_name }}
  cancel-in-progress: false

permissions:
  contents: write
  pull-requests: write

jobs:
  land:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
        with:
          fetch-depth: 0
      - uses: UpwanSingh/lanekeeper-action@v1
        with:
          mode: land
          cloud-token: ${{ secrets.LANEKEEPER_TOKEN }}
          cloud-api-url: https://lanekeeper.example.com
          build-command: npm ci && npm run build
          test-command: npm test
```

The triggers each have a job: a label adds or removes a pull request, a review can approve one, a push to the
base branch moves the line on, and the schedule picks up anything else. GitHub runs schedules on the default branch
only, at most every five minutes. The `concurrency` group lets one run per base branch go at a time; later runs wait
instead of being cancelled. Merges made with the workflow's own token don't start new workflow runs, so one run keeps
landing until the queue is empty or it reaches `land-max`.

Each run:

1. Reads the queue and the open pull requests into the base branch, and works out the
   [blast radius](/docs/triage) of every labeled or queued one against the base branch and the others.
2. Brings the queue up to date: a closed pull request leaves it, so does one that joined by label and lost it,
   and a newly labeled one joins. A pull request from a fork is turned away, because the queue would run its code
   next to a token that can write. Then it orders the queue with the merge plan.
3. A pull request whose blast radius needs a human waits for approval: an `APPROVED` review on its current head from
   someone with write or admin access to the repository. A new push drops an earlier approval. Team admins can also
   approve it on the dashboard.
4. Lands from the front of the line. The first pull request is merged onto the tip of the base branch as a
   throwaway commit, and `build-command` and `test-command` run on it. If it passes, GitHub merges the pull request
   at exactly the commit that was checked. Without build or test commands, Lanekeeper only checks that it still
   merges cleanly. After each landing, the next pull request's blast radius is worked out again on the new base
   branch; if it now needs a human, it goes back to waiting for approval.
5. If the merge conflicts or a command fails, only that pull request leaves the queue. Lanekeeper comments on it
   with the command that failed, its exit code and the line that failed (or that it no longer merges cleanly), and
   goes on with the next one. The failing line stays on GitHub, in the comment and the run's log; the team server
   only learns the step, the exit code and which pull requests landed before it.

| Input | Default | Description |
|---|---|---|
| `land-label` | `lanekeeper:land` | The label that puts a pull request in the queue. |
| `merge-method` | `merge` | How pull requests are merged: `merge`, `squash`, or `rebase`. |
| `land-base` | the event's branch (the pushed branch or the pull request's base), else the default branch | The base branch whose queue this run works on. |
| `land-max` | `10` | Most pull requests one run lands. |
| `cloud-token` | none | A `ci`-scoped token from the dashboard. Store it as a repository secret. |
| `cloud-api-url` | none | Your team server's address. Nothing is sent anywhere without it. |

If GitHub refuses a merge because a required check or review is missing, or because the pull request changed since
it was checked, the pull request goes back in line and the run stops; the next run tries again. Without
`contents: write` and `pull-requests: write` the queue can't merge, and it says so: it only suggests an order, like
the merge plan.

The dashboard's Landing tab shows the queue in order and what landed or left recently, and lets team members add or
take out pull requests. Not built yet: `land: auto` in the config file, and testing several pull requests in one
combined run.

## Safety

- Code from a fork's pull request is never built. With `build-command` or `test-command`, the Action builds this
  pull request together with other open pull requests from the same repository, so their code runs in this job.
  That code was pushed by someone with write access to the repository.
- Build and test commands run in a throwaway clone outside the workspace, with git hooks off and a short list of
  environment variables (`PATH`, `HOME`, `CI`, locale and toolchain locations) and a temp directory of their own.
  The Action's inputs and token, the runner's internal tokens, the workspace path and the locations of the files
  that set later steps' environment and outputs (`GITHUB_ENV`, `GITHUB_PATH`, `GITHUB_OUTPUT`, and
  `RUNNER_TEMP`, where hosted runners keep them) aren't passed to them, and the clone has no credentials in its
  git config.
- That keeps tokens out of the commands' environment, but it isn't a sandbox: the commands run as the same OS
  user as the job, which can read the workspace and the job's other processes, and can still write those files
  if it goes looking for them. Don't give a job that runs build
  or test commands secrets or permissions you wouldn't give every writer to the repository; set
  `persist-credentials: false` on `actions/checkout` there.
- The config and repository policy come from the base branch, never from the pull request being checked, so a
  pull request can't ignore files or switch rules off to pass. A change to them applies once it merges.
- Pull requests from forks get a read-only token from GitHub. The Action then annotates the job log instead of
  creating a check run.
- The landing queue's job holds a token that can merge. Its build and test commands run code from pull requests
  pushed by people with write access, never from forks, in the same throwaway clone and short environment as above.
  Don't give that job any other secrets.
- If Lanekeeper itself fails, the job gets a warning and passes; `fail-on` only applies to clashes and
  `fail-on-triage` only to the blast radius. When triage can't run, `triage-tier` is `none` and it fails nothing.
