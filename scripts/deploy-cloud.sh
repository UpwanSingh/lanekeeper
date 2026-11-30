#!/bin/sh
# Deploys the team service to one environment from this machine (the GitHub workflow deploy-cloud.yml does the same
# once CLOUD_DEPLOY and an API token are set): D1 migrations, the API Worker (apps/cloud) at api.<env>, then the
# dashboard built against that API and deployed at app.<env>. Uses this machine's wrangler login.
#
#   sh scripts/deploy-cloud.sh staging|production
#
# Secrets are set separately (scripts/cloud-secrets.sh); a missing optional secret only turns its feature off.
set -eu
env="${1:-}"
case "$env" in staging | production) ;; *) echo "usage: sh scripts/deploy-cloud.sh staging|production" >&2; exit 2 ;; esac
cd "$(dirname "$0")/.."
wrangler() { (cd "$1" && shift && "$OLDPWD/apps/cloud/node_modules/.bin/wrangler" "$@"); }
# The JavaScript reads the environment's API_URL from the config; its ${…} is for node, not the shell.
# shellcheck disable=SC2016
api=$(node -e '
  const text = require("node:fs").readFileSync("apps/cloud/wrangler.jsonc", "utf8");
  const env = text.slice(text.indexOf(`"${process.argv[1]}": {`));
  console.log(/"API_URL"\s*:\s*"([^"]+)"/.exec(env)?.[1] ?? "");
' "$env")
[ -n "$api" ] || { echo "deploy-cloud: no API_URL for $env in apps/cloud/wrangler.jsonc" >&2; exit 1; }

pnpm --filter @lanekeeper/cloud typecheck
# The audit archive's bucket (R2 must be enabled on the account once, in the Cloudflare dashboard).
bucket="lanekeeper-audit-$env"
if ! wrangler apps/cloud r2 bucket list | grep -q "name:[[:space:]]*$bucket\$"; then
  echo "deploy-cloud: creating R2 bucket $bucket"
  wrangler apps/cloud r2 bucket create "$bucket"
fi
wrangler apps/cloud d1 migrations apply "lanekeeper-$env" --remote --env "$env"
wrangler apps/cloud deploy --env "$env"
VITE_API_URL="$api" pnpm --filter dashboard build
wrangler apps/dashboard deploy --env "$env"
# A new custom domain can take a few minutes to resolve everywhere; 000 then means "not yet", not "down".
code=$(curl -s -o /dev/null -w '%{http_code}' "$api/v1/health" || true)
echo "deploy-cloud: $env deployed; $api/v1/health answered $code"
