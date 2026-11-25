# 0009 — GitHub Action

- Status: accepted
- Date: 2026-11-25
- Milestone: M8

## Context

PLAN.md §16. The Action checks a pull request against the other open pull requests into the same base, inside
the customer's CI (code never leaves it). Docs read 2026-11-25: docs.github.com metadata syntax, workflow
commands, variables, events that trigger workflows, workflow syntax (permissions), REST: api-versions, pulls,
issue comments, check runs, pagination, rate limits; "checking out pull requests locally"; GitHub changelog
2026-09-23 (Node 20 removed from runners).

## Contract (as documented)

- **Runtime:** `runs.using: node24` (Node 20 is no longer available on hosted runners). Input `x-y` arrives as
  `INPUT_X-Y` (upper-cased, spaces → `_`, hyphens kept). Outputs: `name=value` lines appended to `$GITHUB_OUTPUT`;
  job summary: markdown appended to `$GITHUB_STEP_SUMMARY` (1 MiB per step). Annotations:
  `::error file=…,line=…,title=…::message`.
- **Context:** `GITHUB_EVENT_PATH` (payload), `GITHUB_REPOSITORY`, `GITHUB_API_URL` (use it for GHES),
  `GITHUB_WORKSPACE`. For `pull_request`, `GITHUB_SHA` is the test merge commit, **not** the head; the head is
  `pull_request.head.sha` in the payload.
- **REST:** headers `Accept: application/vnd.github+json`, `Authorization: Bearer`, `X-GitHub-Api-Version`
  (`2022-11-28` is supported until 2028-03-10; latest is `2026-03-10`). `GET /repos/{o}/{r}/pulls?state=open&base=…`
  (`per_page` ≤ 100, `Link: rel="next"` pagination). Issue comments: `GET/POST /issues/{n}/comments`,
  `PATCH /issues/comments/{id}`; body limit not documented (65,536 characters in practice).
  `POST /check-runs` (`name`, `head_sha`, `status`, `conclusion`, `output.title/summary/text/annotations`;
  summary and text ≤ 65,535 characters; **≤ 50 annotations per request**, more via `PATCH /check-runs/{id}`,
  which appends). Annotation: `path`, `start_line`, `end_line`, `annotation_level` (notice/warning/failure),
  `message`, `title` (≤ 255).
- **Permissions:** `checks: write` (check runs), `issues: write` / `pull-requests: write` (comments),
  `contents: read`. Pull requests from forks get a **read-only** `GITHUB_TOKEN`.
- **Pull heads:** `git fetch origin pull/N/head`; `refs/pull/` is read-only. Rate limit: 1,000 requests/hour per
  repository for `GITHUB_TOKEN`; at most 80 content-creating requests per minute.
- No documented sticky-comment mechanism: a hidden HTML marker in the body is the common pattern.

## Decision

- `@lanekeeper/action`: plain `fetch` REST client (no Octokit), zod-validated inputs, event and responses,
  bundled with tsup into one `dist/index.js` plus the tree-sitter wasm assets.
- Git: deepen a shallow checkout (`fetch --unshallow`), fetch the base tip and every pull head **without creating
  refs** (they land in `FETCH_HEAD`), then verify each head sha. Change sets are computed straight from the head
  commits (`computeCommitChangeSet`), pairwise rules run on all open pull requests, and `git merge-tree` decides
  text overlap for this pull request's pairs that share files.
- Combined check (R10): only when `build-command`/`test-command` is set. Risky pairs = a high clash or shared
  files, worst first, at most `max-pairs`. Every build is **on top of the current base tip**: "together" is
  base + this head + the other head, "alone" is base + one head, each merged with `merge-tree` and committed
  with `commit-tree` (never pushed). **R10 is reported only when the pair fails together and both pull requests
  pass alone** (stricter than PLAN.md's "this PR alone", for precision); a stale branch that breaks against
  the base is therefore not blamed on its pair.
- Security: build/test commands never run code from a fork's head (only `head.repo == this repository`). They
  run in a throwaway `git clone --shared --no-checkout` of the workspace (objects shared, **config not**: the
  token actions/checkout stores as `http.…extraheader` in `.git/config` stays out of reach), checked out with
  hooks disabled, with `INPUT_*`, `GITHUB_TOKEN` and the runner's internal tokens removed from the environment.
  Each command runs in its own process group, so `command-timeout-minutes` kills everything it started.
- Network git calls (unshallow, base and head fetches) get a 15-minute limit; pull heads are fetched together
  and, if that fails, one by one, each failure logged.
- Report: one sticky comment, the first **bot-authored** comment carrying `<!-- lanekeeper:report -->` (a person
  can't hijack it by pasting the marker), edited in place; a hidden `<!-- lanekeeper:state … -->` fingerprint of
  what a push can recompute (clash ids and severities without R10, merge order). Text from the analysis is
  escaped (no @mentions or HTML) and build output is shown as code. A check run
  named "Lanekeeper" (conclusion failure / neutral / success) with annotations at this pull request's clash
  lines; when the token can't create check runs (forks), `::error`/`::warning` workflow commands instead.
  Job summary and outputs (`verdict`, `clashes`, `state`) always.
- `push` to a base branch re-checks its open pull requests (no combined builds) and edits a comment only when the
  fingerprint changed, saying that earlier build results return with the pull request's next update; it posts a
  first comment only when the result isn't "safe". Comments are listed once per pull request.
- Exit code by `fail-on`. Lanekeeper's own errors are reported as a warning and exit 0 (fail open).

## Consequences

- Verified: 8 tests drive the Action end to end on a GitHub-like fixture (bare origin with `refs/pull/N/head`,
  shallow clone, fake REST API with pagination and a 403 for forks), including a real combined-failure detection
  and comment snapshots; one E2E test runs the built `dist/index.js` with `node` as the runner does.
- **Unverified:** not run on GitHub-hosted runners (pushing is not authorized in this build). The dogfood workflow
  (`.github/workflows/lanekeeper.yml`) is written but has never run. Publishing `lanekeeper/action@v1` needs its
  own repository with the built `dist/` committed (SETUP.md).
- Not built: `cloud-token` (team mode) is accepted and ignored until M10; `actions/cache` of change sets by head
  sha (each run recomputes; the parse cache is in memory).
