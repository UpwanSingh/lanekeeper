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
  `https://lanekeeper.pages.dev`. `astro.config.mjs` takes `site` from it; pages read `Astro.site` /
  `import.meta.env.SITE`; the OG images, the config schema's `$id` and the audit's canonical check use the same
  helper. Nothing in the site's source names the host any more, except two Markdown lines (the `curl … | sh`
  install command and the `lk init` config comment in the CLI) that can't read configuration; the audit flags any
  built page that links to one of the project's hosts other than the configured one, so those can't go stale
  unnoticed.
- **Links point at the real repository**, `github.com/UpwanSingh/lanekeeper`: the header, footer, docs, install
  script, plugin marketplace path and the cosign identity in the quick start. The organization can be created
  later; until then the repository must be public for those links to work.
- **Contact without mailboxes.** Security reports go through GitHub's private vulnerability reporting
  (`/security/advisories/new`); privacy, legal and sales questions through a new issue. Both pages say a
  mailbox will follow with the domain.
- **Deploying.** `pnpm deploy:web` (`scripts/deploy-web.sh`) builds, creates the Pages project if it doesn't
  exist, and uploads `apps/web/dist` with wrangler. It needs a one-time `wrangler login` or an API token. The
  `_headers` and `_redirects` files from ADR 0020 apply as they are.
- **Moving to a domain later** is `SITE_URL=https://lanekeeper.in pnpm deploy:web`, the two Markdown lines, and
  a custom domain on the Pages project; `lanekeeper.pages.dev` keeps working and should redirect (Pages "Bulk
  redirects" or a `_redirects` rule once the domain is primary).

## Consequences

- The CLI's `lk init` writes a `lanekeeper.pages.dev` docs link into users' config files; versions released
  before a domain exists will carry it. Acceptable: the address stays valid after a move if the redirect is set.
- The API (`api.lanekeeper.dev`) and the dashboard are not deployed by this; team sync stays "not hosted yet",
  as the docs already say.
- `UpwanSingh/lanekeeper` is private at the time of writing, so the links are dead until it is made public.
