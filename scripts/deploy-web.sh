#!/bin/sh
# Builds the website and uploads it to Cloudflare Pages (free plan; the site is served at
# https://lanekeeper.pages.dev until a domain is attached; SETUP.md). Needs a Cloudflare login once:
#   pnpm --filter @lanekeeper/cloud exec wrangler login
# or CLOUDFLARE_API_TOKEN (Pages: Edit) and CLOUDFLARE_ACCOUNT_ID in the environment.
#
#   pnpm deploy:web                      production (the `master` branch of the Pages project)
#   pnpm deploy:web --branch preview     a preview deployment at <branch>.lanekeeper.pages.dev
set -eu
cd "$(dirname "$0")/.."
project="${PAGES_PROJECT:-lanekeeper}"
wrangler() { pnpm --filter @lanekeeper/cloud exec wrangler "$@"; }

pnpm --filter web build
# The project is created on first use (idempotent: an existing project is left alone).
wrangler pages project list 2>/dev/null | grep -q "^│ $project " ||
  wrangler pages project create "$project" --production-branch master
wrangler pages deploy apps/web/dist --project-name "$project" --branch "${2:-master}" --commit-dirty=true
