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
- Publish the Action: create the repository `lanekeeper/action`, copy `packages/action/action.yml`, `dist/`
  (from `pnpm --filter @lanekeeper/action build`) and a README into it, commit `dist/` (the runner doesn't build
  it), tag `v1.0.0`, move the `v1` tag to it, and publish to the GitHub Marketplace from the release page.
- Dogfood: `.github/workflows/lanekeeper.yml` runs the Action from this repository on its own pull requests; it
  needs the repository setting "Workflow permissions: read and write" or the permissions block it declares.
- Users add the workflow `lk init --ci` writes (permissions: contents read, pull-requests write, issues write,
  checks write). For the combined check they set `build-command` (including the dependency install) and
  `test-command`.

### Website (apps/web)

- Domain: register `lanekeeper.dev` (or change `site` in `apps/web/astro.config.mjs` and the URLs in the docs).
- Cloudflare Pages: create a project from the repository, build command `pnpm --filter web build`, output
  directory `apps/web/dist`, Node version from `.nvmrc`.
- Demo video: record the 30-second demo and set `PUBLIC_DEMO_VIDEO_URL` in the Pages environment; the home page
  shows it only when set.
- Legal: have counsel review `apps/web/src/pages/privacy.astro` and `terms.astro` before launch, and set up the
  addresses they name (privacy@, legal@, security@, sales@lanekeeper.dev).
- GitHub organization `lanekeeper` with the repository `lanekeeper/lanekeeper` (the plugin marketplace,
  docs and footer link to it).

### Team service (apps/cloud, Cloudflare)

1. Cloudflare account on the **Workers Paid** plan (Durable Objects with SQLite storage and D1 in production).
2. Create the D1 databases and put their ids in `apps/cloud/wrangler.jsonc` (`env.staging` and `env.production`):
   `pnpm --filter @lanekeeper/cloud exec wrangler d1 create lanekeeper-staging` (and `lanekeeper-production`).
3. Apply the schema: `pnpm --filter @lanekeeper/cloud exec wrangler d1 migrations apply lanekeeper-production --remote --env production`.
4. GitHub OAuth app (github.com/settings/developers): callback URL `https://api.lanekeeper.dev/v1/auth/github/callback`.
   Store its credentials as Worker secrets: `wrangler secret put GITHUB_CLIENT_ID --env production` and
   `GITHUB_CLIENT_SECRET`. Never set `DEV_LOGIN` outside local development.
5. Routes/custom domains: `api.lanekeeper.dev` → the Worker (`wrangler deploy --env production`).
6. Local development needs none of this: `pnpm --filter @lanekeeper/cloud dev` runs the Worker, D1 and the room in
   workerd; `apps/cloud/test/harness.ts` shows the local setup the tests use (`DEV_LOGIN=1` for sign-in without GitHub).
