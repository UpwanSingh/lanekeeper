# Human setup steps

Everything in this repository builds and is tested locally with emulators and mocks. The steps below need a
human (accounts, payments, DNS, secrets) before a production launch. Each step says what to create and where the
value goes. Keep secrets out of the repository.

## Local development (no accounts needed)

1. Node ≥ 22.13 (24+ recommended) and git ≥ 2.38.
2. `npm i -g pnpm` (Node 25+ no longer ships corepack), then `pnpm i` and `pnpm check`.
3. Optional: `pnpm bench` (accuracy gates) and `pnpm perf` (performance budgets).
4. When GitHub-hosted runners aren't available (for example while the account's Actions billing is blocked),
   `scripts/ci-local.sh` runs the CI workflow on this machine: the Linux jobs in Docker with act
   (`brew install act`, Docker running), the macOS job natively, each from a fresh clone of HEAD. Windows isn't
   covered. `--report` posts each result to the commit as a `local-ci/<job>` status, which the pull request shows.

## Agents other than Claude Code (per developer, optional)

- **Cursor:** `lk init` writes `.cursor/mcp.json`, `.cursor/hooks.json` and `.cursor/rules/lanekeeper.mdc`.
  Cursor may ask you to enable the project's MCP server and hooks the first time.
- **Codex CLI:** register the MCP server once: `codex mcp add lanekeeper -- lanekeeper mcp` (or add
  `[mcp_servers.lanekeeper]` with `command = "lanekeeper"`, `args = ["mcp"]` to `~/.codex/config.toml`).
  Codex reads the `AGENTS.md` block `lk init` writes.

## Before the first public release

The sections below are filled in as each milestone lands (cloud, billing, SSO, release).

### GitHub

- Everything users fetch lives under the GitHub account `UpwanSingh` (ADR 0022): the repository
  `UpwanSingh/lanekeeper`, the Action `UpwanSingh/lanekeeper-action` and the tap `UpwanSingh/homebrew-tap`.
  Nobody owns a `lanekeeper` organization; never point users at it unless you register it first (whoever does
  would serve the Action every `lk init --ci` workflow runs). The CLI reads the names from
  `packages/cli/src/project.ts`; the release workflow uses the repository's own owner.
- Push this repository; enable GitHub Actions. The CI workflow (`.github/workflows/ci.yml`) runs on macOS,
  Ubuntu and Windows and has not been run yet (pushing was not authorized during the build).
- Publish the Action: the release workflow pushes `action.yml` + `dist/` to `UpwanSingh/lanekeeper-action` and moves its `v1`
  tag on every release; see "Releases" below for the repository and token it needs.
- Dogfood: `.github/workflows/lanekeeper.yml` runs the Action from this repository on its own pull requests; it
  needs the repository setting "Workflow permissions: read and write" or the permissions block it declares.
- Users add the workflow `lk init --ci` writes (permissions: contents read, pull-requests write, issues write,
  checks write). For the combined check they set `build-command` (including the dependency install) and
  `test-command`.

### Website (apps/web)

The site runs free on Cloudflare as a Worker with static assets only (`lanekeeper-site`, `apps/web/wrangler.jsonc`;
ADR 0022), at the custom domain `lanekeeper.dev`, bought on Cloudflare Registrar. Mail to security@, privacy@,
legal@ and sales@lanekeeper.dev is forwarded by Cloudflare Email Routing; the site names those addresses.

- Deploy: `pnpm --filter @lanekeeper/cloud exec wrangler login` once, then `pnpm deploy:web` (builds, checks the
  config's custom domain is SITE_URL's host, deploys; Cloudflare creates the domain's DNS record and certificate).
  `www.lanekeeper.dev` isn't served: add a proxied DNS record and a Redirect Rule to the apex if you want it.
- Zone settings: keep Cloudflare Web Analytics' automatic injection OFF for lanekeeper.dev (the CSP blocks its
  beacon and the privacy policy promises no third-party trackers), and Bot Fight Mode, "Block AI bots" and the
  managed robots.txt OFF (ADR 0023).

- Make the repository public: the site links to `github.com/UpwanSingh/lanekeeper` (header, footer, releases, the
  plugin marketplace path) and names its private vulnerability reporting as the second security contact. In the
  repository settings turn on "Private vulnerability reporting" (Security → Code security).
- After the first deploy: verify `lanekeeper.dev` in Google Search Console (a Domain property, verified with a DNS
  TXT record in Cloudflare) and Bing Webmaster Tools (import from Search Console), and submit
  `https://lanekeeper.dev/sitemap-index.xml`. Check that `https://lanekeeper.dev/.well-known/security.txt` is
  served. HSTS preload (hstspreload.org) is not set; decide on it later. The build writes `dist/_headers` (security
  headers with a Content-Security-Policy hashed per build; ADR 0020) and copies `public/_redirects`; Pages applies
  both. To move the site to another origin, change `SITE_URL` (apps/web/scripts/site-url.ts), `SITE_URL` in
  `packages/cli/src/project.ts`, the `homepage` fields in `packages/cli/package.json` and
  `plugin/.claude-plugin/plugin.json`, and the `curl` lines in `quick-start.md` and the install script's header;
  the site audit flags any page that still names the old host.
- Demo video: record the 30-second demo and set `PUBLIC_DEMO_VIDEO_URL` in the Pages environment; the home page
  shows it only when set.
- Legal: have counsel review `apps/web/src/pages/privacy.astro` and `terms.astro` before launch; they mark the
  owner's decisions (operator, minimum age, governing law) with `CONFIRM` comments in the source.

### Team service (apps/cloud, Cloudflare)

The `api.lanekeeper.dev` / `app.lanekeeper.dev` names below are the intended ones (the domain is owned; ADR 0022). Until the hosted API runs, the CLI has no default server
(`lk login` asks for `--server` or `LANEKEEPER_API_URL`) and sends no telemetry unless `LANEKEEPER_TELEMETRY_URL`
is set. When it exists, give those a default again (`packages/cli/src/team.ts`, `packages/cli/src/telemetry.ts`).

1. Cloudflare account on the **Workers Paid** plan (Durable Objects with SQLite storage and D1 in production).
2. Create the D1 databases and put their ids in `apps/cloud/wrangler.jsonc` (`env.staging` and `env.production`):
   `pnpm --filter @lanekeeper/cloud exec wrangler d1 create lanekeeper-staging` (and `lanekeeper-production`).
3. Create the audit archive buckets the Worker writes daily JSONL to:
   `pnpm --filter @lanekeeper/cloud exec wrangler r2 bucket create lanekeeper-audit-staging` (and
   `lanekeeper-audit-production`; the names are in `wrangler.jsonc`). Lifecycle rules on the bucket decide how long
   archives outlive the 90-day log.
4. Apply the schema: `pnpm --filter @lanekeeper/cloud exec wrangler d1 migrations apply lanekeeper-production --remote --env production`.
5. GitHub OAuth app (github.com/settings/developers): callback URL `https://api.lanekeeper.dev/v1/auth/github/callback`.
   Store its credentials as Worker secrets: `wrangler secret put GITHUB_CLIENT_ID --env production` and
   `GITHUB_CLIENT_SECRET`. Never set `DEV_LOGIN` outside local development.
6. Routes/custom domains: `api.lanekeeper.dev` → the Worker (`wrangler deploy --env production`).
   The `EDGE_LIMITER` rate limiting binding (ADR 0021) uses `namespace_id` 1001 (staging) and 1002 (production);
   change them in `wrangler.jsonc` if your account already uses those ids.
   Zone protection in the Cloudflare dashboard for `lanekeeper.dev` (not in code): turn on the WAF managed
   ruleset and "Always Use HTTPS"; add a rate-limiting rule for `api.lanekeeper.dev` as an outer layer (for
   example 1,000 requests per minute per IP, block for 1 minute). DDoS mitigation is on by default. For the
   website's hostname keep Bot Fight Mode, "Block AI bots" and Cloudflare's managed robots.txt OFF: they challenge
   or disallow AI crawlers and agents, which the site wants to reach it (ADR 0023). Bot protection can apply to
   the API hostname only.
7. Local development needs none of this: `pnpm --filter @lanekeeper/cloud dev` runs the Worker, D1 and the room in
   workerd; `apps/cloud/test/harness.ts` shows the local setup the tests use (`DEV_LOGIN=1` for sign-in without GitHub).

### Dashboard (apps/dashboard, Cloudflare Pages)

- Cloudflare Pages project from the repository: build command `pnpm --filter dashboard build`, output directory
  `apps/dashboard/dist`, and a single-page-app fallback (serve `index.html` for unknown routes).
- Set `VITE_API_URL` in the Pages build environment to the API origin (`https://api.lanekeeper.dev`); it is baked in
  at build time. Point the custom domain `app.lanekeeper.dev` at the project.
- The API's `APP_URL` (in `wrangler.jsonc`) must equal the dashboard origin: it is the CORS origin and the required
  `Origin` for a browser opening the room. Keep the two in step when the domain changes.
- The build writes `dist/_headers` (CSP for that `VITE_API_URL`, no framing, `noindex`; ADR 0021). If Sentry or
  PostHog is switched on, set their `VITE_*` variables at build time too so the CSP allows them.
- Local development needs nothing extra: `pnpm --filter dashboard dev` (port 4321) against `pnpm --filter @lanekeeper/cloud dev`
  (port 8787). Sign in with the local "GitHub login" box (the Worker runs with `DEV_LOGIN=1`).

### Third-party secrets (apps/cloud)

- `SECRETS_KEY`: 32+ random characters, e.g. `openssl rand -base64 32`, set with
  `wrangler secret put SECRETS_KEY --env production`. Separate keys are derived from it (HKDF) to encrypt stored
  Slack bot tokens and IdP client secrets, to sign Slack's OAuth `state` and to sign the SSO cookie (ADR 0024).
  Without it, or with a weak one (shorter than 32 characters, or a short phrase repeated), Slack and SSO are off and
  the Worker logs an error. Changing it makes stored Slack installs and SSO connections unreadable: reconnect them.

### Billing — Paddle (apps/cloud)

1. A Paddle Billing account (sandbox first). Create the **Team** product with a monthly and a yearly price; put the
   price ids in `wrangler.jsonc` as `PADDLE_PRICE_TEAM_MONTH` / `PADDLE_PRICE_TEAM_YEAR` (vars, not secrets) for each
   environment. An Enterprise contract's price ids go in `PADDLE_PRICE_ENTERPRISE` (comma-separated). A
   subscription with any other price is ignored (logged as an error), never treated as a paid plan; while no Team
   price is set, webhooks answer 500 and Paddle retries them (ADR 0024).
2. Approve a **default payment link** in Paddle (Checkout settings) — `POST /transactions` only returns a checkout URL
   once one exists.
3. Secrets: `wrangler secret put PADDLE_API_KEY --env production` and `PADDLE_WEBHOOK_SECRET`. `PADDLE_API_URL` (var)
   has no default: `wrangler.jsonc` sets `https://sandbox-api.paddle.com` for staging and `https://api.paddle.com`
   for production. Use sandbox keys only with the sandbox URL; a self-hosted server must set it too.
4. Add a webhook destination pointing at `https://api.lanekeeper.dev/v1/webhooks/paddle`, subscribed to
   `subscription.*`, `transaction.completed` and `transaction.payment_failed`. The notification secret it shows is
   `PADDLE_WEBHOOK_SECRET`. Subscriptions must be started from the dashboard's checkout: a subscription belongs to
   the org whose checkout created it, and one created any other way (another price page, the Paddle dashboard) is
   ignored even if its `custom_data.org_id` names an org.
5. Billing is optional: with `PADDLE_API_URL`, `PADDLE_API_KEY` or `PADDLE_WEBHOOK_SECRET` unset, orgs keep their
   trial and the checkout/portal buttons report "not configured" instead of failing. A person's first org gets
   the 14-day Team trial; their later orgs start on Free, and nobody owns more than five orgs.
6. Live account: Paddle reviews the domain before it can take payments (sandbox needs no review). Submit
   `lanekeeper.dev`; what the review asks for is linked from every page's footer: a product description (home,
   docs), pricing (`/pricing`), terms naming the seller's legal name (`/terms`), the refund policy (`/refunds`) and
   the privacy policy (`/privacy`). Identity verification is an ID check; business documents aren't asked of a
   sole proprietor.
7. Refunds: `/refunds` promises a full refund of any charge asked for within 14 days. Issue it in Paddle
   (Transactions → the order → Refund) and cancel the subscription there too, as the policy says. Card refunds are
   only possible within 120 days of the transaction.

### Slack (apps/cloud)

1. Create a Slack app (api.slack.com/apps). OAuth scopes (bot): `chat:write`, `channels:read`. Redirect URL:
   `https://api.lanekeeper.dev/v1/slack/oauth/callback`.
2. Store its credentials as Worker secrets: `wrangler secret put SLACK_CLIENT_ID --env production` and
   `SLACK_CLIENT_SECRET`. `SLACK_API_URL` (var) defaults to `https://slack.com/api`; tests point it at a mock.
3. `SECRETS_KEY` (above) must be set for Slack to be offered; without `SLACK_CLIENT_ID` the dashboard shows "Slack
   isn't set up on this server". Each org then connects Slack and picks a channel from the dashboard's Settings page.

### Self-hosted server (apps/server)

An alternative to `apps/cloud` for teams that can't send code metadata to Cloudflare. Serves the same HTTP
API and team sync (the same room code as the cloud's Durable Object) over Node with SQLite, on a single node.
`node scripts/selfhost-e2e.ts` checks a build end to end: docker compose, two machines signing in with `lk login`,
linking with `lk sync on`, and seeing each other's clash.

1. Run it with Docker: `docker compose up -d` from the repository root builds `apps/server/Dockerfile`, publishes
   it on `127.0.0.1:${PORT:-8080}` only (plain HTTP must not face the network), and keeps the
   database in the `lanekeeper-data` volume (after a release, the image is also on GHCR as
   `ghcr.io/<owner>/lanekeeper-server:<version>`). Or run from source with
   `pnpm --filter @lanekeeper/server start` (Node 22.13+).
2. Environment: `API_URL` (its own public URL, e.g. `https://lanekeeper.internal`), `APP_URL` (the dashboard
   origin, for CORS and the `Origin` the dashboard needs), `DATABASE_PATH` (default `./lanekeeper.sqlite`),
   `PORT` (default 8080) and `HOST` (default `127.0.0.1`; use `0.0.0.0` inside a container).
   Optional: `GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET` for web sign-in; `SECRETS_KEY` (32+ random chars) to
   enable Slack and SSO; `PADDLE_*` (including `PADDLE_API_URL`) to enable billing; `DEV_LOGIN=1` **only** on a
   local host (dev sign-in then answers only loopback clients; in Docker, sign in with
   `docker compose exec server ...`). The server refuses to start with both `DEV_LOGIN=1` and `TRUST_PROXY=1`.
3. Put it behind a TLS reverse proxy on the same host and set `TRUST_PROXY=1`. If the proxy runs on another
   machine, publish the port on an address it can reach with `LANEKEEPER_BIND=0.0.0.0` (or a specific interface)
   and firewall it to the proxy. `TRUST_PROXY=1` makes the rate limiter on `/auth/device/*`,
   `/tokens` and the Slack callback key on each client (the last `x-forwarded-for` entry, which the proxy
   appends). Without `TRUST_PROXY` the socket address is used and `x-forwarded-for` is ignored — correct when
   clients connect directly, but behind a proxy every client would then share the proxy's bucket. Only set
   `TRUST_PROXY=1` when a proxy really is in front: otherwise clients could write the header themselves.
4. Nothing else changes for clients: `lk login --server https://lanekeeper.internal`, the Action's
   `cloud-api-url`, and the dashboard's `VITE_API_URL` all point at the self-host.
5. License (ADR 0029): set `LANEKEEPER_LICENSE` to the license text, or save it as `license.key` beside the
   database (in Docker: `/data/license.key`, or point `LANEKEEPER_LICENSE_FILE` at it). The server verifies it
   offline at start-up and logs whose license it runs under and until when; it keeps starting for 14 days after
   the expiry date, then refuses. A license that doesn't verify stops the server. Without a license it runs as an
   evaluation with at most 3 users. Seats count the people who belong to at least one organization: once that many
   do, adding another person (creating an org, accepting an invite, SSO or SCIM) gets `403 seat_limit`. Members
   keep working, and removing a member frees their seat.

### Self-host licenses (owner)

The license-signing key is an Ed25519 pair made on 2026-11-30. The private half is
`~/.config/lanekeeper/license-signing.pem` on the owner's machine (mode 600, never committed); keep a copy in a
password manager, because losing it means re-keying every customer. The public half is `LICENSE_PUBLIC_KEY` in
`apps/server/src/license.ts`.

- Issue a license: `node scripts/license/issue.ts --licensee "Acme Corp" --seats 50 --expires 2027-12-31`. It
  prints the license (send it to the customer) and checks it against the key the server ships with.
- Rotate the key: generate a new pair, replace `LICENSE_PUBLIC_KEY`, release, and re-issue every customer's
  license; licenses from the old key stop verifying on servers running the new release.

### Single sign-on, SCIM and verified domains (per org)

Needs `SECRETS_KEY` on the API (client secrets are stored encrypted). Then, per organization:

1. In your identity provider (Okta, Entra ID, Google Workspace, Keycloak, …) create an OpenID Connect web
   application: authorization code flow, client authentication `client_secret_basic`, scopes `openid email
   profile`, and the redirect URI shown in the dashboard's Settings → Single sign-on
   (`<API_URL>/v1/auth/sso/callback`).
2. In Settings → Single sign-on, an owner (SSO, verified domains and SCIM are owner-only) enters the issuer URL
   (https; its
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

6. SAML (or other protocols) through WorkOS: create a WorkOS account, connect the org's IdP to a WorkOS
   organization, add the API's callback (`<API_URL>/v1/auth/sso/callback`) as a redirect URI in WorkOS, and enter the
   WorkOS organization id, client id and API key in Settings → Single sign-on.
7. Verified domains: Settings → Verified domains gives a TXT record to publish at `_lanekeeper.<domain>` in the
   domain's DNS; then people can start SSO with their work email.
8. SCIM: Settings → Directory sync creates a token; in the IdP's provisioning settings enter the base URL
   (`<API_URL>/v1/scim/v2`) and the token as a bearer token. A provisioned person's first SSO sign-in links to
   their account only through the SSO connection the org had when they were provisioned (or its first connection,
   if SSO came later). After switching the org to another identity provider, people provisioned under the old one
   are refused until the directory deprovisions and provisions them again (ADR 0024).

Not yet: mapping IdP groups to roles, and a plan gate.

### Releases (npm, binaries, Homebrew, Action, image)

The release pipeline is `.github/workflows/release.yml` (ADR 0016). `pnpm release:dry-run` builds every artifact
locally into `dist-release/` (needs Docker, and Bun ≥ 1.4 as `bun` or `BUN=/path/to/bun`); a manual run of the
workflow with "dry-run" checked does the same in CI and smoke-tests each binary on its own platform.

1. **GitHub settings.** The repository must be public for npm provenance. "Allow GitHub Actions to create and
   approve pull requests" stays off: commits here are authored by the repo owner only, and a pull request opened
   by the workflow's token runs no CI. Changesets still pushes the version commit to `changeset-release/master`;
   the owner copies it to their own branch and opens the PR (step 3).
2. **npm.**
   - Create the npm account or org that will own `lanekeeper`, with 2FA.
   - Publish the first version by hand, because trusted publishing is configured on an existing package (done:
     0.2.0 by hand on 2026-11-29; trusted publishing set up and validated by 0.2.1 on 2026-11-30). Download
     the `release` artifact from a dry-run workflow run, or run `pnpm release:dry-run`, then run
     `npm publish --access public dist-release/npm/lanekeeper-0.1.0.tgz`.
   - On npmjs.com → `lanekeeper` → Settings → Trusted publishing, add GitHub Actions with the repository's owner
     and name, and workflow `release.yml`. Tick direct `npm publish` under allowed actions (configurations created
     after 2026-09-03 default to staged publishing only). No npm token is stored in GitHub.
   - `packages/cli/package.json` `repository.url` must name the repository that runs the workflow exactly. It says
     `UpwanSingh/lanekeeper`; change it (and the install script's `repo=`, `packages/cli/src/project.ts`, and the
     site links) if the public repository lives elsewhere. `release.yml` derives the Action and tap repositories
     and the formula's download URLs from the repository it runs in.
3. **Turn releases on.** Add the repository variable `RELEASE_ENABLED` = `true`. From then on:
   - Each `pnpm changeset` entry merged to master updates the `changeset-release/master` branch (the workflow's
     "create pull request" step then fails by design). Open the version PR from an owner-authored copy:
     `git switch -c UpwanSingh/version-X.Y.Z origin/master && git cherry-pick origin/changeset-release/master &&
     git commit --amend --reset-author -m "Version packages: X.Y.Z"`, push, and open it against master.
   - Merging that pull request publishes the version: npm, a GitHub Release with the binaries, `SHA256SUMS`, its
     Sigstore bundle, SBOMs and the Homebrew formula, and the image on GHCR.
4. **GHCR.** Nothing to create; the workflow pushes `ghcr.io/<owner>/lanekeeper-server` with its own token. After
   the first push, set the package's visibility to private (GitHub → Packages → lanekeeper-server → Settings →
   Change visibility): the self-host server is proprietary (ADR 0026), and the website doesn't advertise the image.
5. **Action repository.**
   - Create `UpwanSingh/lanekeeper-action` with a README (Marketplace listing text). `lk init --ci` and the docs
     already point at `UpwanSingh/lanekeeper-action@v1`.
   - Access: a write deploy key for that repository only, its private half stored as the secret
     `ACTION_REPO_DEPLOY_KEY` (set up 2026-11-29). To rotate: `ssh-keygen -t ed25519`, `gh repo deploy-key add
     key.pub -R UpwanSingh/lanekeeper-action --allow-write`, `gh secret set ACTION_REPO_DEPLOY_KEY < key`.
   - Each release commits `action.yml` + `dist/`, tags `v<version>` and moves `v1`.
   - Publish the listing to the Marketplace once from a release page in that repository.
6. **Homebrew tap.** `UpwanSingh/homebrew-tap`, written through a write deploy key for that repository only
   (secret `HOMEBREW_TAP_DEPLOY_KEY`, set up 2026-11-29; rotate as above); each release writes
   `Formula/lanekeeper.rb`. Users run
   `brew install upwansingh/tap/lanekeeper`.
7. **MCP Registry and plugin.** `server.json` (repository root) is the MCP Registry entry
   `io.github.UpwanSingh/lanekeeper`; the release workflow's `mcp-registry` job publishes it after npm, logging in
   with GitHub OIDC (no secret). The registry accepts it only if the published `packages/cli/package.json` has the
   same `mcpName`. `pnpm release:version` (what Changesets runs) copies the CLI version into `server.json` and the
   plugin manifests; a test fails if they drift. Anthropic's plugin directory takes submissions at
   claude.ai/directory/manage (a paid claude.ai plan); `claude plugin validate ./plugin --strict` passes.
8. **Install script.** `apps/web/public/install` is served by the website at `https://lanekeeper.dev/install`;
   nothing to do beyond deploying the site. It downloads over HTTPS only, and verifies `SHA256SUMS`' Sigstore
   signature against `release.yml`'s identity when the user has cosign (otherwise it says only the checksum was
   checked), so keep publishing `SHA256SUMS.sigstore.json` with every release.
9. **Cloud deploy.** Create a Cloudflare API token (Workers Scripts edit, D1 edit, account read).
   - Store it as the `CLOUDFLARE_API_TOKEN` secret, with `CLOUDFLARE_ACCOUNT_ID`, in GitHub environments named
     `staging` and `production`. Add a required reviewer on `production`.
   - Set the repository variable `CLOUD_DEPLOY` = `true`. `.github/workflows/deploy-cloud.yml` then deploys staging
     on master and production only when run by hand.
   - Or from this machine with its wrangler login: enable R2 once in the Cloudflare dashboard, put the secrets in
     `.context/launch/cloud.<env>.env` (gitignored; `NAME=value` lines) and run `sh scripts/cloud-secrets.sh <env>`,
     then `sh scripts/deploy-cloud.sh <env>`. That applies the D1 migrations, deploys the API at `api.<env>` and the
     dashboard (`apps/dashboard/wrangler.jsonc`, a static-assets Worker built with that API) at `app.<env>`; the
     custom domains get their DNS records and certificates on the first deploy. Staging's D1 database
     (`lanekeeper-staging`) exists; production's (`lanekeeper-production`, in Eastern North America, near most
     users) exists too.
     `node scripts/smoke-cloud.ts <api-url> <app-url>` then checks, from outside and without an account, what a
     stranger can reach: security headers, CORS for the dashboard only, dev sign-in and unsigned webhooks refused,
     the 1 MiB body limit, signed-out API and room requests refused, the device flow, and the dashboard's headers.
10. **Code signing (optional).** Binaries are signed with Sigstore (keyless, through the workflow's identity).
   macOS notarization and Windows Authenticode need an Apple Developer ID and a Windows code-signing certificate.
   Neither is wired up; until then macOS Gatekeeper may quarantine a binary downloaded in a browser (the install
   script and Homebrew aren't affected).
11. **Error reports and product analytics (optional).** Both stay off until configured (ADR 0017):
    - Sentry: create projects for the API and the dashboard. Store the API's DSN as a Worker secret
      (`wrangler secret put SENTRY_DSN --env production`, and `SENTRY_ENVIRONMENT` as a var), and set
      `VITE_SENTRY_DSN` (and optionally `VITE_SENTRY_ENVIRONMENT`) in the dashboard's Pages build environment. A
      self-hosted server takes `SENTRY_DSN` from its environment.
    - PostHog: create a project and set `VITE_POSTHOG_KEY` (its project token) and, for EU Cloud,
      `VITE_POSTHOG_HOST=https://eu.i.posthog.com` in the Pages build environment.
    - Uptime: point a monitor (Cloudflare Health Checks, Better Stack, …) at `https://api.lanekeeper.dev/v1/health`.
    CLI telemetry is Lanekeeper's own: opt-in, anonymous, `POST /v1/telemetry`, and sent only when
    `LANEKEEPER_TELEMETRY_URL` names a server (there is no default until the hosted API exists).
