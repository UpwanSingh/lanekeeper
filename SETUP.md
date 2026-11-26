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

### Dashboard (apps/dashboard, Cloudflare Pages)

- Cloudflare Pages project from the repository: build command `pnpm --filter dashboard build`, output directory
  `apps/dashboard/dist`, and a single-page-app fallback (serve `index.html` for unknown routes).
- Set `VITE_API_URL` in the Pages build environment to the API origin (`https://api.lanekeeper.dev`); it is baked in
  at build time. Point the custom domain `app.lanekeeper.dev` at the project.
- The API's `APP_URL` (in `wrangler.jsonc`) must equal the dashboard origin: it is the CORS origin and the required
  `Origin` for a browser opening the room. Keep the two in step when the domain changes.
- Local development needs nothing extra: `pnpm --filter dashboard dev` (port 4321) against `pnpm --filter @lanekeeper/cloud dev`
  (port 8787). Sign in with the local "GitHub login" box (the Worker runs with `DEV_LOGIN=1`).

### Third-party secrets (apps/cloud)

- `SECRETS_KEY`: 32+ random characters, used to encrypt stored Slack bot tokens and to sign Slack OAuth `state`.
  `wrangler secret put SECRETS_KEY --env production` (e.g. `openssl rand -base64 32`). Without it, Slack is disabled.

### Billing — Paddle (apps/cloud)

1. A Paddle Billing account (sandbox first). Create the **Team** product with a monthly and a yearly price; put the
   price ids in `wrangler.jsonc` as `PADDLE_PRICE_TEAM_MONTH` / `PADDLE_PRICE_TEAM_YEAR` (vars, not secrets).
2. Approve a **default payment link** in Paddle (Checkout settings) — `POST /transactions` only returns a checkout URL
   once one exists.
3. Secrets: `wrangler secret put PADDLE_API_KEY --env production` and `PADDLE_WEBHOOK_SECRET`. Set `PADDLE_API_URL`
   (var) to `https://api.paddle.com` for production (the default is the sandbox).
4. Add a webhook destination pointing at `https://api.lanekeeper.dev/v1/webhooks/paddle`, subscribed to
   `subscription.*`, `transaction.completed` and `transaction.payment_failed`. The notification secret it shows is
   `PADDLE_WEBHOOK_SECRET`.
5. Billing is optional: with `PADDLE_API_KEY`/`PADDLE_WEBHOOK_SECRET` unset, orgs keep their 14-day trial and the
   checkout/portal buttons report "not configured" instead of failing.

### Slack (apps/cloud)

1. Create a Slack app (api.slack.com/apps). OAuth scopes (bot): `chat:write`, `channels:read`. Redirect URL:
   `https://api.lanekeeper.dev/v1/slack/oauth/callback`.
2. Store its credentials as Worker secrets: `wrangler secret put SLACK_CLIENT_ID --env production` and
   `SLACK_CLIENT_SECRET`. `SLACK_API_URL` (var) defaults to `https://slack.com/api`; tests point it at a mock.
3. `SECRETS_KEY` (above) must be set for Slack to be offered; without `SLACK_CLIENT_ID` the dashboard shows "Slack
   isn't set up on this server". Each org then connects Slack and picks a channel from the dashboard's Settings page.

### Self-hosted server (apps/server)

An alternative to `apps/cloud` for teams that can't send code metadata to Cloudflare. Serves the same HTTP
API over Node with SQLite; **team sync (the room WebSocket) is Cloudflare-only in this release and will be
ported in v2.1** — the server returns 503 on `GET /v1/repos/:repoId/room` with a pointer to the cloud, and
the org overview reports zero live counts.

1. Install & build nothing — run from source with `pnpm --filter @lanekeeper/server start` (Node 22.13+).
2. Environment: `API_URL` (its own public URL, e.g. `https://lanekeeper.internal`), `APP_URL` (the dashboard
   origin, for CORS and the `Origin` the dashboard needs), `DATABASE_PATH` (default `./lanekeeper.sqlite`),
   `PORT` (default 8080) and `HOST` (default `127.0.0.1`; use `0.0.0.0` inside a container).
   Optional: `GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET` for web sign-in; `SECRETS_KEY` (32+ random chars) to
   enable Slack; `PADDLE_*` to enable billing; `DEV_LOGIN=1` **only** on a local host.
3. Put it behind a TLS reverse proxy and set `TRUST_PROXY=1`, so the rate limiter on `/auth/device/*`,
   `/tokens` and the Slack callback keys on each client (the last `x-forwarded-for` entry, which the proxy
   appends). Without `TRUST_PROXY` the socket address is used and `x-forwarded-for` is ignored — correct when
   clients connect directly, but behind a proxy every client would then share the proxy's bucket. Only set
   `TRUST_PROXY=1` when a proxy really is in front: otherwise clients could write the header themselves.
4. Nothing else changes for clients: `lk login --server https://lanekeeper.internal`, the Action's
   `cloud-api-url`, and the dashboard's `VITE_API_URL` all point at the self-host.

### Single sign-on (per org, OpenID Connect)

Needs `SECRETS_KEY` on the API (client secrets are stored encrypted). Then, per organization:

1. In your identity provider (Okta, Entra ID, Google Workspace, Keycloak, …) create an OpenID Connect web
   application: authorization code flow, client authentication `client_secret_basic`, scopes `openid email
   profile`, and the redirect URI shown in the dashboard's Settings → Single sign-on
   (`<API_URL>/v1/auth/sso/callback`).
2. In Settings → Single sign-on, an owner or admin enters the issuer URL (https; its
   `/.well-known/openid-configuration` must name the same issuer), the client id, the client secret, and the
   email domains allowed to join (for example `acme.com`). Only people whose email is in one of those domains,
   and not marked unverified by the IdP, can sign in — even if the IdP lets others sign up.
3. People sign in from the dashboard's sign-in page with the organization's short name. Their first sign-in
   creates their account and adds them as a member. SSO accounts are never merged with existing GitHub accounts
   by email.
4. Optional: "Require SSO for admins and members". Members then reach the org only through SSO: in the browser,
   and with API tokens or `lk login` sign-ins created from an SSO session. Tokens created earlier from a GitHub
   session stop working for them. Owners can always sign in with GitHub, so this can't lock the org out.
5. Self-hosted servers: the API refuses issuers on internal IP addresses, but a public DNS name that resolves
   to an internal address can't be told apart. Restrict the server's outbound network access to the internet
   (or to your IdP) if org admins aren't fully trusted.

Not yet: SAML, SCIM directory sync, domain verification, changing an SSO member's role, and a plan gate (all v2.1).
