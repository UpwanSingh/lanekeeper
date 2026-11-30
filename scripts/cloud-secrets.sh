#!/bin/sh
# Sets the API Worker's secrets for one environment from .context/launch/cloud.<env>.env (gitignored, mode 600;
# NAME=value lines, blank values skipped). Each value goes to `wrangler secret put` on stdin and is never printed.
# SECRETS_KEY is generated here once per environment when the file doesn't set it. Delete the file afterwards.
#
#   sh scripts/cloud-secrets.sh staging|production
set -eu
env="${1:-}"
case "$env" in staging | production) ;; *) echo "usage: sh scripts/cloud-secrets.sh staging|production" >&2; exit 2 ;; esac
cd "$(dirname "$0")/.."
file=".context/launch/cloud.$env.env"
[ -f "$file" ] || { echo "cloud-secrets: $file doesn't exist" >&2; exit 1; }
put() { (cd apps/cloud && printf '%s' "$2" | node_modules/.bin/wrangler secret put "$1" --env "$env" >/dev/null) && echo "  set $1"; }
existing=$(cd apps/cloud && node_modules/.bin/wrangler secret list --env "$env" 2>/dev/null || echo "[]")
# `if`, not `[ … ] && put`: an empty value would make the loop's status 1 and stop the script under `set -e`.
grep -E '^[A-Z][A-Z0-9_]*=' "$file" | while IFS='=' read -r name value; do
  if [ -n "$value" ]; then put "$name" "$value"; fi
done
if ! grep -qE '^SECRETS_KEY=.+' "$file" && ! printf '%s' "$existing" | grep -q '"SECRETS_KEY"'; then
  put SECRETS_KEY "$(openssl rand -base64 32)"
fi
echo "cloud-secrets: done for $env (values not shown). Delete $file once everything works."
