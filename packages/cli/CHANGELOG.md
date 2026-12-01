# lanekeeper

## 0.4.0

### Minor Changes

- cc7db5e: Blast-radius triage (M15): every lane and pull request gets a tier, contained, coordinated or needs a human, from what it changes that other code can feel: exported APIs with their uses on main and in other lanes, migrations, dependencies and clashes. `lk triage` and the MCP tool `lanekeeper_triage` show it; the GitHub Action adds it to its comment, sends it to the team dashboard, sets the `triage-tier` output and can fail the job with the new `fail-on-triage` input (off by default). R4 no longer reports two lanes that end with the same file, and two commands starting the daemon at once no longer fail on Windows.

## 0.3.0

### Minor Changes

- e8d1946: Codex hooks: `lk init` writes `.codex/hooks.json`, and each `apply_patch` edit is checked before Codex writes it (every file in the patch), with session briefs and post-edit clash reports. R6 no longer warns when a type or class only gains optional members. The self-hosted server verifies an offline Ed25519 license and enforces its seats.

## 0.2.2

### Patch Changes

- fca6b93: The npm package names its MCP Registry entry (`mcpName: io.github.UpwanSingh/lanekeeper`), so `lanekeeper mcp` can be listed in the official MCP Registry, and the Claude Code plugin carries the release's version and an icon.

## 0.2.1

### Patch Changes

- e34eb2a: The npm package now includes the README, the Apache-2.0 LICENSE and the NOTICE (0.2.0 on npm was published without them), and is the first version published by the release workflow with npm provenance.

## 0.2.0

### Minor Changes

- First public release. Versions 0.1.0 to 0.1.9 on npm belonged to an earlier, removed package of the same name, and npm never reuses a version, so Lanekeeper's first release is 0.2.0.
