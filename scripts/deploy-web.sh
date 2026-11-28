#!/bin/sh
# Builds the website and uploads it to Cloudflare Pages (free plan): the project `getlanekeeper`, served at the
# custom domain https://lanekeeper.dev (SITE_URL; SETUP.md). Needs a Cloudflare login once:
#   pnpm --filter @lanekeeper/cloud exec wrangler login
# or CLOUDFLARE_API_TOKEN (Pages: Edit) and CLOUDFLARE_ACCOUNT_ID in the environment.
#
#   pnpm deploy:web                      production (the `master` branch of the Pages project)
#   pnpm deploy:web --branch preview     a preview deployment at <branch>.getlanekeeper.pages.dev
#
# Pages subdomains are global: when another account already has the name, Cloudflare gives the project a suffixed
# subdomain instead. The site's canonical URLs and the `curl … | sh` install command name SITE_URL's host, so the
# script refuses to deploy unless the project actually serves that host.
set -eu
cd "$(dirname "$0")/.."
project="${PAGES_PROJECT:-getlanekeeper}"
wrangler() { pnpm --filter @lanekeeper/cloud exec wrangler "$@"; }
# SITE_URL's host, as the build uses it (apps/web/scripts/site-url.ts).
host=$(node --input-type=module -e 'import { siteHost } from "./apps/web/scripts/site-url.ts"; console.log(siteHost())')

# The project's domains (its pages.dev subdomain and any custom domains), one per line, or "missing".
domains() {
  wrangler pages project list --json | node -e '
    let raw = "";
    process.stdin.on("data", (d) => { raw += d; });
    process.stdin.on("end", () => {
      const list = JSON.parse(raw.slice(raw.indexOf("["), raw.lastIndexOf("]") + 1));
      const p = list.find((x) => x["Project Name"] === process.argv[1]);
      console.log(p ? p["Project Domains"].split(", ").filter(Boolean).join("\n") : "missing");
    });
  ' "$project"
}

pnpm --filter web build
# The project is created on first use (idempotent: an existing project is left alone).
found=$(domains)
if [ "$found" = missing ]; then
  wrangler pages project create "$project" --production-branch master
  found=$(domains)
fi
if ! printf '%s\n' "$found" | grep -qxF "$host"; then
  echo "deploy-web: Pages project '$project' serves: $(printf '%s' "$found" | tr '\n' ' ')" >&2
  echo "deploy-web: but the site is built for $host (SITE_URL). Its install command and canonical URLs would" >&2
  echo "deploy-web: point at a host this project doesn't serve. Not deploying. Pick a free PAGES_PROJECT name" >&2
  echo "deploy-web: and change the site's address everywhere it is written (SETUP.md); for a custom domain," >&2
  echo "deploy-web: attach it to the project first." >&2
  exit 1
fi
wrangler pages deploy apps/web/dist --project-name "$project" --branch "${2:-master}" --commit-dirty=true
