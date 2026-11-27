# Changesets

Every user-facing change adds a changeset: `pnpm changeset`, pick the bump, write one line for the changelog.
All Lanekeeper packages share one version (`fixed` in `config.json`); only `lanekeeper` is published to npm,
the rest are bundled into it. The release workflow turns pending changesets into a version PR and publishes on
merge (ADR 0016).
