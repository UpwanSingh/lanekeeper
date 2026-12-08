# 0037 — Clashes across repositories (Team)

Status: accepted (2026-12-08), reviewed by the release session.

## Context

Lanekeeper finds clashes between lanes of one repository. Teams with shared libraries and services get broken
across repositories instead: a lane in `acme/auth` changes `login()`'s signature, `acme/web` and `acme/billing`
import `login` from `@acme/auth`, and nothing connects the two until a release of the library breaks their builds.
Merge queues and CI see one repository at a time; AI reviewers see one diff. Nobody owns "this change breaks code in
other repositories of the same organization, before it merges".

The parts exist:
- the analysis already parses every import, and resolves a bare specifier (`@acme/auth`, `acme_auth`) to
  `external`;
- R2/R3/R6 already compare an exported symbol's arity and shape between a change and the code that uses it;
- team sync already sends symbol names (or keyed hashes, ADR 0019) to the org's server, never code.

## Decision

A new rule, **R11 — breaks consumers in other repositories**, a Team feature, deterministic like the rest.

### What each repository publishes (base branch only, metadata only)

- **As a producer:** the package names it builds (`package.json` `name`, workspace packages, `pyproject.toml`
  `[project] name`) and, per package, its **public** symbols with arity and shape hash. Public means reachable from
  the package's entry points: the `exports` map (subpaths included), else `main`/`module`/`types`; for Python, the
  top-level package's `__init__` and its re-exports. Re-exports through barrel files are followed with the
  resolver the change model already uses. One it can't follow is dropped, never guessed. A change to an internal
  `login` in a module the entry points don't reach is never matched against consumers of the public `login`.
- **As a consumer:** for each external package it imports, the imported names and how they're used (call arity,
  member access, extends or implements), with a count and up to 3 file paths.
- Uploaded to `PUT /v1/repos/:id/surface` by **both** the daemon (on base-branch moves) and the Action (on pushes
  to the default branch), keyed by the base commit. The server keeps an upload only if its `baseCommittedAt` is
  newer than or equal to the stored one (equal is the same commit and a no-op), so whoever saw the newest base
  wins. The Action is never older than a machine's base. Payloads are capped (5,000 exports, 20,000 consumer uses;
  413 over that) and validated with zod. No code, no file contents.
- **Hashed mode:** names and paths are hashed as team sync already does. Matching across repositories only works
  when every repository in the org hashes with the same key. ADR 0019's key is per org, so it does. A repository in
  plain mode and one in hashed mode never match each other, so the rule stays quiet rather than raising a false R11.

### Where it is stored

- **D1 is the source of truth:** `repo_surfaces (repo_id PK, org_id, base_commit, base_committed_at, json,
  uploaded_at)`, plus a derived `org_consumers (org_id, package, symbol, repo_id, uses, paths_json)` rebuilt for
  that repository on each upload. Both tables are part of org deletion (`deleteOrgData`, #110), as the privacy
  policy promises.
- `GET /v1/repos/:id/consumers` (`ci` or `read` token) serves the Action's PR check, which never goes through a room.
- The producing repository's room loads the consumers of the packages it builds once and keeps them in memory. The
  upload endpoint calls a room RPC, `surfaceChanged()`, on each producer room an upload affects, and a 10-minute
  TTL is the safety net. Querying D1 on every lane update would be too many subrequests.

### Where clashes are found

- **The room of the producing repository.** On every lane update and PR check, a change to a public symbol
  (removed, arity narrowed, shape altered: the R2/R3/R6 tests) of a package some other repository of the org
  consumes opens an R11 clash. The clash names the consuming repositories, how many uses each has, up to 3 paths,
  and when the consumer data was taken ("acme/web's imports as of 3 Dec"). Severity follows the underlying test:
  removed or narrowed means high, shape change means warn. An additive change (a new optional parameter, a new
  member) raises nothing.
- **The Action** on a pull request in the producing repository reports the same, so the check fails or warns
  before the library change merges.
- **Each developer's daemon** in the producing repository runs the same detector on its lanes, so `lk status`, the
  MCP tools and the hooks show R11, and the pre-edit hook warns (or blocks, in block mode) *before* the breaking
  edit is written. It fetches the consumers every 10 minutes and after each surface upload, and keeps the last copy
  offline. A 403 (no Team plan) or team sync turned off clears them. In hashed mode it reads the server's tokens by
  hashing its own public names, since only those can match. Consumers' paths stay unreadable and show as "a file in
  <repository>".
- **The consuming side** sees nothing new until the producer's change lands. A later step could show "a pending
  change in acme/auth will break you".

### Plan and limits

- Team plan: the consumer index lives in the org's team service. Below Team, uploads are dropped (`rows: 0`, as for
  usage) and no R11 is raised, matching #116. A self-hosted server is Enterprise, so it has it. Within one
  repository everything stays free and local, as today.
- Languages: TypeScript/JavaScript (npm package names, `exports` subpaths) and Python (distribution name to
  import name via `pyproject` and top-level packages) first; the same languages R2/R3 cover in depth.
- Precision over recall: a consumer is matched only by exact package name and public name. A version mismatch
  (the consumer pinned an old major version) lowers confidence to warn and says so.
- Bench: two-repository fixtures with a precision gate like the others (≥ 0.95 for high), including the negatives:
  an internal symbol changed, an additive change, and a consumer pinned to an old major version (warn).

## Work split (proposed)

| Part | Web/product session | Release/cloud session |
|---|---|---|
| `protocol`: `RepoSurface` schema (producer exports, consumer uses), R11 clash fields | drafts with tests | reviews |
| `analysis`: package identity, external-use extraction, export surface | owns | reviews |
| `rules`: R11 detection, bench cases (two-repo fixtures) | owns | reviews |
| cloud: `PUT /repos/:id/surface`, org consumer index, room R11 on lane updates | reviews | owns |
| daemon upload on base moves; Action upload and PR report | reviews | owns |
| dashboard (R11 in the live view and PR page), docs, pricing line, changelog | owns | reviews |

## Risks

- **Stale consumer data:** the index is only as fresh as each repository's last base-branch upload. The clash
  says when the consumer data was taken.
- **Monorepos:** inside one repository this is already R2/R3. R11 is only for crossing repository boundaries.
- **Privacy:** same boundary as team sync. Hashed mode applies to the new fields, and the privacy page gains one
  line ("which packages a repository imports from other repositories of your organization, by name").
