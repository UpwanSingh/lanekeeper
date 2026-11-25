# Human setup steps

Everything in this repository builds and is tested locally with emulators and mocks. The steps below need a
human (accounts, payments, DNS, secrets) before a production launch. Each step says what to create and where the
value goes. Keep secrets out of the repository.

## Local development (no accounts needed)

1. Node ≥ 22.13 (24+ recommended) and git ≥ 2.38.
2. `npm i -g pnpm` (Node 25+ no longer ships corepack), then `pnpm i` and `pnpm check`.
3. Optional: `pnpm bench` (accuracy gates) and `pnpm perf` (performance budgets).

## Agents other than Claude Code (per developer, optional)

- **Cursor:** `lk init` writes `.cursor/mcp.json`, `.cursor/hooks.json` and `.cursor/rules/lanekeeper.mdc`.
  Cursor may ask you to enable the project's MCP server and hooks the first time.
- **Codex CLI:** register the MCP server once: `codex mcp add lanekeeper -- lanekeeper mcp` (or add
  `[mcp_servers.lanekeeper]` with `command = "lanekeeper"`, `args = ["mcp"]` to `~/.codex/config.toml`).
  Codex reads the `AGENTS.md` block `lk init` writes.

## Before the first public release

The sections below are filled in as each milestone lands (cloud, billing, SSO, release).

### GitHub

- Create the GitHub org/user that will own the public repository and the Action (plan: `lanekeeper`).
- Push this repository; enable GitHub Actions. The CI workflow (`.github/workflows/ci.yml`) runs on macOS,
  Ubuntu and Windows and has not been run yet (pushing was not authorized during the build).
