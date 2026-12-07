# 0037 — Clashes across repositories (Team)

Status: proposed (2026-12-08). Open for review before any code.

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
  `[project] name`) and, per package, its exported symbols with arity and shape hash. That's the same data the change
  model holds for its own base.
- **As a consumer:** for each external package it imports, the imported names and how they're used (call arity,
  member access, extends or implements), with a count and up to 3 file paths.
- Computed by the daemon on base-branch moves (or by the Action on pushes to the default branch), uploaded to
  `PUT /v1/repos/:id/surface`, replacing that repository's previous upload. Hashed sync hashes names and paths as it
  already does. No code, no file contents.

### Where clashes are found

- **The room of the producing repository.** On every lane update and PR check, a change to an exported symbol
  (removed, arity narrowed, shape altered: the R2/R3/R6 tests) of a package some other repository of the org
  consumes opens an R11 clash. The clash names the consuming repositories, how many uses each has, and up to 3
  paths. Severity follows the underlying test: removed or narrowed means high, shape change means warn.
- **The Action** on a pull request in the producing repository reports the same, so the check fails or warns
  before the library change merges.
- **The consuming side** sees nothing new until the producer's change lands. A later step could show "a pending
  change in acme/auth will break you".

### Plan and limits

- Team plan: the consumer index lives in the org's team service. Within one repository everything stays free
  and local, as today.
- Languages: TypeScript/JavaScript (npm package names, `exports` subpaths) and Python (distribution name to
  import name via `pyproject` and top-level packages) first; the same languages R2/R3 cover in depth.
- Precision over recall: a consumer is matched only by exact package name and exported name. A version mismatch
  (the consumer pinned an old major version) lowers confidence to warn and says so.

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
