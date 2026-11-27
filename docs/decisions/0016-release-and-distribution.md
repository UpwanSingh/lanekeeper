# 0016 — Release, distribution and telemetry

- Status: accepted
- Date: 2026-11-27
- Milestone: M14

## Context

PLAN.md §31–32: changesets, npm with provenance, single-file binaries for five platforms with checksums and
cosign signatures, a Homebrew tap and an install script, the Action with a moving `v1` tag, the cloud deploy
pipeline, a multi-arch self-host image on GHCR, and opt-in anonymous CLI telemetry. The M14 gate is a dry run that
produces all of it without publishing anything.

Sources (retrieved 2026-11-27):

- npm trusted publishing, https://docs.npmjs.com/trusted-publishers (read).
- changesets/action, https://github.com/changesets/action README and `action.yml` at tag `v2.1.2` (read). The
  changesets config reference (`docs/config-file-options.md`) returned 404; the config contract below comes from
  the JSON schema shipped in `@changesets/config@4.0.1` (installed with `@changesets/cli@3.0.3`).
- sigstore/cosign-installer README (`v4.1.4`); `cosign sign-blob --help` / `verify-blob --help` from
  `ghcr.io/sigstore/cosign/cosign:v3.1.6` (read locally).
- docker/build-push-action README (`v7`); latest release tags of every action used, from the GitHub API.
- Bun's executables docs (bun.com/docs/bundler/executables and bun.sh/…) returned 404. Bun's behaviour below was
  established by probing Bun 1.4.5 directly (see "Bun single-file binaries").

## Contract

**npm trusted publishing.** npm CLI ≥ 11.5.1 and Node ≥ 22.14; the job needs `id-token: write`; no token for
publishing; provenance is attached automatically from GitHub Actions (public repository and package). The trusted
publisher is configured per package on npmjs.com (owner, repository, workflow file name `release.yml`, optional
environment). `package.json` `repository.url` must match the repository exactly. A new configuration must publish
successfully within 2 days, and configurations created after 2026-09-03 allow only `npm stage publish` unless
"direct publish" is ticked.

**Changesets.** `.changeset/config.json` keys used: `fixed` (one version for every package), `access: public`,
`baseBranch: master`, `privatePackages: { version: true, tag: false }` (the bundled internal packages are private
but keep the shared version), `ignore` (`web`, `dashboard`). `changesets/action@v2.1.2` (for Changesets v3) inputs:
`commit-message`, `pr-title`, `publish-script`, …; outputs `published`, `published-packages`, `has-changesets`,
`pr-number`; needs `contents: write` and `pull-requests: write`, and the repository setting that lets Actions open
pull requests.

**cosign (v3).** Keyless blob signing in Actions: `cosign sign-blob --yes --bundle <file>.sigstore.json <file>`
with `id-token: write`; verification: `cosign verify-blob <file> --bundle … --certificate-oidc-issuer
https://token.actions.githubusercontent.com --certificate-identity-regexp '^https://github.com/<owner>/<repo>/\.github/workflows/release\.yml@'`.
Images: `cosign sign --yes <image>@<digest>`.

**Bun single-file binaries (probed, Bun 1.4.5).**

- `bun build --compile --target=<t> entry.js <assets…>` embeds the extra files. By default their names get a
  content hash; `--asset-naming=[dir]/[name].[ext]` keeps the relative directory and name.
- At runtime, embedded files live under `/$bunfs/root/`. `import.meta.url` is `file:///$bunfs/root/<entry>`, and
  `process.argv` is `["bun", "/$bunfs/root/<entry>", …]`, while `process.execPath` is the binary itself.
- A top-level asset (no directory) is embedded under a literal `./` name that `readFileSync` can't open. Every asset
  must therefore sit in a subdirectory (`wasm/`, `grammars/`, `queries/`).
- Targets: `bun-darwin-arm64`, `bun-darwin-x64`, `bun-linux-x64[-baseline]`, `bun-linux-arm64`,
  `bun-windows-x64[-baseline]`. The default x64 runtime needs AVX2; `-baseline` does not.

**Telemetry wire format.** `POST /v1/telemetry` takes `TelemetryEventSchema` (`packages/protocol/src/telemetry.ts`):
a strict object `{ v: 1, command, durationMs, exitCode, version, os, arch }` where `command` matches
`^[a-z]+( [a-z]+)?$`. Anything else is a 400. This is the exact list on the privacy page.

**Workers observability.** `wrangler.jsonc` sets `"observability": { "enabled": true, "redact_query_string": true }`
per environment, so Workers Logs keep request metadata without query strings (which can carry OAuth codes).

## Decision

- **One npm package.** `lanekeeper` is a single self-contained JS bundle: tree-sitter is WebAssembly and SQLite is
  `node:sqlite`, so nothing is platform-specific. All dependencies are dev dependencies (the bundle inlines them),
  and the packed tarball installs with zero dependencies. The esbuild-style optional `@lanekeeper/cli-<platform>`
  packages in PLAN.md §32 aren't needed. The internal `@lanekeeper/*` packages are `private` (they export
  TypeScript sources and are bundled), so only `lanekeeper` is published. The binaries are for machines without
  Node.
- **Binaries.** `scripts/release/dry-run.ts` compiles `packages/cli/dist/bin.js` plus `wasm/`, `grammars/` and
  `queries/` for five targets. The x64 Linux and Windows builds use `-baseline`, so CPUs and VMs without AVX2 still
  work.
  - `analysis` locates the tree-sitter runtime through `locateFile` (`./wasm/web-tree-sitter.wasm` next to the
    bundle).
  - The daemon client spawns `process.execPath daemon run` with no script argument when it is running inside a
    compiled binary (its entry is under `/$bunfs/`).
- **One artifact path.** The dry-run script is what CI runs (`--skip-docker`; the image is built multi-arch in its
  own job). It produces:
  - the npm tarball, checked with `npm publish --dry-run`
  - the Action bundle
  - the binaries
  - CycloneDX SBOMs from `anchore/syft:v1.57.2`
  - `SHA256SUMS`, with flat file names so `sha256sum -c` and the install script work on side-by-side downloads
  - a cosign signature from an ephemeral key, verified, with no transparency-log upload (`cosign:v2.6.1` image)

  The real release signs the same `SHA256SUMS` keylessly with cosign v3 (`--bundle`).
- **`.github/workflows/release.yml`.**
  - On master, Changesets maintains the "Version packages" pull request.
  - When the CLI's version has no `v<version>` tag and the repository variable `RELEASE_ENABLED` is `true`, the
    workflow publishes:
    - npm (trusted publishing, provenance)
    - the image, built with buildx for `linux/amd64,linux/arm64` with provenance and SBOM attestations, pushed to
      `ghcr.io/<owner>/lanekeeper-server` and signed by digest
    - a GitHub Release with the binaries, tarballs, SBOMs, `SHA256SUMS` + `.sigstore.json` and the Homebrew formula
    - the Action repository (`lanekeeper/action`: tag `v<version>`, move `v1`) and the tap (`lanekeeper/homebrew-tap`),
      each only when its push token secret exists
  - Before anything publishes, every binary is smoke-tested on a native runner for its platform
    (`scripts/release/smoke.sh`: a three-worktree repository, expecting the R2 clash). The install script is tested
    against the built assets.
  - A manual run with `dry-run` checked does everything except publish.
- **Install script.** `apps/web/public/install` is served at `https://lanekeeper.dev/install`.
  - It picks the binary for `uname -s`/`uname -m`, downloads it and `SHA256SUMS`, and refuses to install on a
    missing entry or a mismatch.
  - It installs to `~/.local/bin/lanekeeper` with an `lk` link.
  - `LANEKEEPER_VERSION`, `LANEKEEPER_INSTALL_DIR` and `LANEKEEPER_DOWNLOAD_URL` override the defaults.
- **Homebrew.** `scripts/release/homebrew.ts` writes `lanekeeper.rb`: per-platform prebuilt binaries via
  `on_macos`/`on_linux` × `on_arm`/`on_intel`, installed as `lanekeeper`, with an `lk` link.
- **Cloud deploy** (`.github/workflows/deploy-cloud.yml`):
  - Staging deploys on master pushes that touch the Worker or its packages. Production deploys only from a manual
    run.
  - Each run applies the D1 migrations (`wrangler d1 migrations apply --remote`) before `wrangler deploy`.
  - Rollback is `wrangler rollback`. Migrations are additive, so the previous Worker runs on the newer schema.
  - The workflow is off until `CLOUD_DEPLOY` is `true`.
- **Telemetry.** Off by default.
  - `lk telemetry on` stores the choice in `~/.lanekeeper/settings.json`. `DO_NOT_TRACK=1` always wins.
  - One event is sent after each command, with an 800 ms timeout. Failures are silent unless `LANEKEEPER_DEBUG` is
    set.
  - `lk daemon run` and `lk mcp` (long-running and machine-invoked) never report.

## Consequences

- **Binary size.** 114–140 MB per binary: Bun's runtime plus 12 grammars. npm stays the recommended install
  (2.5 MB).
- **Re-check on upgrade:**
  - Bun upgrades: re-run `scripts/release/smoke.sh` on a compiled binary. The `/$bunfs/` path and the asset naming
    are probed behaviour, not a documented contract.
  - cosign major versions: the local dry run pins v2.6.1 (`--tlog-upload=false` signing for the ephemeral key)
    while CI installs v3 through `cosign-installer@v4.1.4`. Re-check the flags when either moves.
- **Not exercised here:**
  - The darwin-x64 and windows-x64 binaries were compiled but not run on this machine (no Rosetta, no Windows).
  - The linux-x64 binary aborts under Docker's qemu user-mode emulation. The default build hit signal 6 and the
    baseline build hung, which is the emulator, not the binary.
  - The release workflow's native smoke jobs are where these run first.
- **First npm publish.** Trusted publishing is configured on an existing package, so `0.1.0` is published once by
  hand (SETUP.md).
