# 0022 — Launching the website without a domain

- Status: accepted
- Date: 2026-11-28

## Context

The site was built for `lanekeeper.dev`, with addresses at that domain for security, privacy, legal and sales
mail, and links to a `lanekeeper` GitHub organization. None of these exist: there is no budget for a domain yet,
no organization, and no mailboxes. Cloudflare Pages serves any project free of charge at
`<project>.pages.dev` with HTTPS, so the site can go live there and move when a domain is bought.

## Decision

- **One configurable origin.** `apps/web/scripts/site-url.ts` holds the origin: `SITE_URL` if set, otherwise
  `https://getlanekeeper.pages.dev`. `astro.config.mjs` takes `site` from it; pages read `Astro.site` /
  `import.meta.env.SITE`; the OG images, the config schema's `$id` and the audit's canonical check use the same
  helper. Nothing in the site's source names the host any more, except the `curl … | sh` install command in a
  Markdown page, which can't read configuration (the CLI's copy is `SITE_URL` in `packages/cli/src/project.ts`); the audit flags any
  built page that links to one of the project's hosts other than the configured one, so those can't go stale
  unnoticed.
- **Links point at the real repository**, `github.com/UpwanSingh/lanekeeper`: the header, footer, docs, install
  script, plugin marketplace path and the cosign identity in the quick start. The organization can be created
  later; until then the repository must be public for those links to work.
- **Contact without mailboxes.** Security reports go through GitHub's private vulnerability reporting
  (`/security/advisories/new`); privacy, legal and sales questions through a new issue. Both pages say a
  mailbox will follow with the domain.
- **Deploying.** `pnpm deploy:web` (`scripts/deploy-web.sh`) builds, creates the Pages project `getlanekeeper` if
  it doesn't exist, refuses to go on unless the project serves `SITE_URL`'s host, and uploads `apps/web/dist` with
  wrangler. It needs a one-time `wrangler login` or an API token. The
  `_headers` and `_redirects` files from ADR 0020 apply as they are.
- **Moving to a domain later** is `SITE_URL=https://lanekeeper.in pnpm deploy:web`, the literal addresses SETUP.md
  lists, and a custom domain on the Pages project; `getlanekeeper.pages.dev` keeps working and should redirect (Pages "Bulk
  redirects" or a `_redirects` rule once the domain is primary).

## Consequences

- The CLI's `lk init` writes a `getlanekeeper.pages.dev` docs link into users' config files; versions released
  before a domain exists will carry it. Acceptable: the address stays valid after a move if the redirect is set.
- The API (`api.lanekeeper.dev`) and the dashboard are not deployed by this; team sync stays "not hosted yet",
  as the docs already say.
- `UpwanSingh/lanekeeper` is private at the time of writing, so the links are dead until it is made public.

## Amendment: only names the owner controls (security audit, 2026-11-28)

The audit found three names users would be sent to that nobody on the project owns, each one free for anyone to
claim:

- **`lanekeeper.pages.dev`** already belongs to an unrelated project. The Pages project is `getlanekeeper`, served at
  `https://getlanekeeper.pages.dev` (unclaimed when checked). Pages gives a suffixed subdomain when a name is
  taken, so `scripts/deploy-web.sh` reads the project's domains (`wrangler pages project list --json`) and stops
  unless they include `SITE_URL`'s host: the install command can never name a host the project doesn't serve.
- **The `lanekeeper` GitHub organization.** The workflow `lk init --ci` writes, the docs, the Homebrew line and the
  release workflow's push targets named `lanekeeper/action` and `lanekeeper/homebrew-tap`; whoever registered the
  organization would run code in every such CI and on every Homebrew install. Everything now lives under the
  owner's account: `UpwanSingh/lanekeeper`, `UpwanSingh/lanekeeper-action` (the release workflow pushes the built
  Action there) and `UpwanSingh/homebrew-tap` (`brew install upwansingh/tap/lanekeeper`). The CLI reads them from
  `packages/cli/src/project.ts`; `release.yml` derives them from the repository's own owner; the docs name them
  literally, and the website audit fails on any built page that names the unowned namespace.
- **`lanekeeper.dev`** (not bought). `security.txt` now gives the security page's contact (GitHub private
  vulnerability reporting), and the audit checks the two agree. The CLI has no default team server (`lk login`
  says none is configured unless `--server` or `LANEKEEPER_API_URL` is given) and sends telemetry only when
  `LANEKEEPER_TELEMETRY_URL` is set. The daemon's and the Action's built-in API defaults are changed separately.
  SETUP.md keeps `api.lanekeeper.dev` where it describes the future domain for a human to set up.

## Amendment (2026-11-28, evening): the domain is bought

The owner bought `lanekeeper.dev` on Cloudflare Registrar and set up Cloudflare Email Routing for security@,
privacy@, legal@ and sales@. `SITE_URL` now defaults to `https://lanekeeper.dev`, served by the Pages project
`getlanekeeper` as its custom domain (the deploy script refuses to deploy until the project serves that host). The
security page and `security.txt` give security@lanekeeper.dev first and GitHub private vulnerability reporting
second; privacy, legal and sales questions go to their mailboxes. The CLI still has no default team server: none is
hosted yet, and `api.lanekeeper.dev` only becomes a default once the API runs there.

## Amendment (2026-11-28, night): served as a Worker with static assets

Creating a classic Pages project failed on this account (Cloudflare API error 8000000; wrangler now "delegates
Pages to Workers"), and run from `apps/cloud` that delegation would have deployed the API's config. The site is
deployed instead as a Worker with static assets only, `lanekeeper-site` (`apps/web/wrangler.jsonc`): no script
runs, so asset requests aren't billable invocations; Cloudflare applies `dist/_headers` and `dist/_redirects` to
the files it serves (checked against the Workers static-assets docs: up to 100 header rules, 2,000 characters a
line); `html_handling: drop-trailing-slash` matches `trailingSlash: "never"`; `not_found_handling: 404-page`
returns `404.html` with a 404. `lanekeeper.dev` is the Worker's custom domain (DNS record and certificate created
by Cloudflare); `workers.dev` and preview URLs are off. `pnpm deploy:web` runs wrangler from `apps/web`, so it
never reads the API's config, and refuses to deploy unless the config's custom domain is SITE_URL's host. First
deployed 2026-11-28 (version e4dbee92); verified live: HTTP→HTTPS 301, security headers, 404 status, trailing-slash
307, `/docs` 301, `security.txt`, `llms.txt`, Markdown mirrors with `X-Robots-Tag: noindex`, sitemap.

## Amendment (2026-11-30): www redirects to the apex

`www.lanekeeper.dev` had no DNS record, so it didn't resolve. The wrangler login has `zone:read` only (no DNS or
Redirect Rules), but `workers_routes:write` lets a Worker take a custom domain with its DNS record and certificate,
as the site does. So a second, tiny Worker, `lanekeeper-www` (`apps/web/www`), owns `www.lanekeeper.dev` and answers
every request with a 301 to the same path and query on `https://lanekeeper.dev`, the canonical host. Only www
requests invoke it; the site stays script-free. `pnpm deploy:web` deploys it after the site.
