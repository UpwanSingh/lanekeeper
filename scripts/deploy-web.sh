#!/bin/sh
# Builds the website and deploys it to Cloudflare as a Worker with static assets only (apps/web/wrangler.jsonc;
# ADR 0022 amendment), served at the custom domain in that file, https://lanekeeper.dev. Free: no script runs, so
# asset requests aren't billable invocations. Needs a Cloudflare login once:
#   pnpm --filter @lanekeeper/cloud exec wrangler login
# or CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in the environment.
#
#   pnpm deploy:web
#
# wrangler runs from apps/web, so it reads the site's config and never the API's (apps/cloud/wrangler.jsonc). The
# site's canonical URLs and the `curl … | sh` install command name SITE_URL's host, so the script refuses to deploy
# unless the config's custom domain is that host.
set -eu
cd "$(dirname "$0")/.."
wrangler() { (cd apps/web && ../cloud/node_modules/.bin/wrangler "$@"); }
# SITE_URL's host, as the build uses it (apps/web/scripts/site-url.ts), and the config's custom domain.
host=$(node --input-type=module -e 'import { siteHost } from "./apps/web/scripts/site-url.ts"; console.log(siteHost())')
domain=$(node -e '
  const text = require("node:fs").readFileSync("apps/web/wrangler.jsonc", "utf8");
  const routes = /"routes"\s*:\s*\[([^\]]*)\]/.exec(text)?.[1] ?? "";
  console.log(/"pattern"\s*:\s*"([^"]+)"[^}]*"custom_domain"\s*:\s*true/.exec(routes)?.[1] ?? "none");
')
if [ "$domain" != "$host" ]; then
  echo "deploy-web: the site is built for $host (SITE_URL) but apps/web/wrangler.jsonc serves $domain." >&2
  echo "deploy-web: its install command and canonical URLs would name a host this deployment doesn't serve. Not deploying." >&2
  exit 1
fi
pnpm --filter web build
# IndexNow (ADR 0027): list the pages that differ from the live site before deploying, submit them after a
# successful deploy. Fails open; it never stops or fails a deploy.
changed=$(mktemp)
trap 'rm -f "$changed"' EXIT
node apps/web/scripts/indexnow.ts snapshot "$changed" || echo "indexnow: snapshot failed; the deploy goes on" >&2
wrangler deploy
node apps/web/scripts/indexnow.ts submit "$changed" || echo "indexnow: submit failed; the deploy is done" >&2
# www.lanekeeper.dev → the apex (apps/web/www; ADR 0022 amendment).
(cd apps/web/www && ../../cloud/node_modules/.bin/wrangler deploy)
