#!/usr/bin/env bash
# Release smoke test (ADR 0016): runs a built lk binary against a three-worktree repository where one lane changes
# login()'s signature and another adds a call in the old form, and expects the R2 clash. The release workflow runs
# it on a native runner for every platform binary.
#
#   scripts/release/smoke.sh path/to/lk
set -euo pipefail

lk="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
work="$(mktemp -d)"
# The daemon may still be writing its state for a moment after it is told to stop, so removal is retried.
cleanup() {
  (cd "$work/berlin" 2>/dev/null && "$lk" daemon stop >/dev/null 2>&1) || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do rm -rf "$work" 2>/dev/null && return 0; sleep 1; done
  rm -rf "$work"
}
trap cleanup EXIT

echo "lk --version: $("$lk" --version)"
cd "$work"
git init -q -b main repo
cd repo
mkdir src
printf 'export function login(user: string): boolean {\n  return user.length > 0;\n}\n' > src/auth.ts
git add -A
git -c user.name=smoke -c user.email=smoke@lanekeeper.dev commit -qm init
git worktree add -q ../moscow -b moscow
git worktree add -q ../berlin -b berlin
printf 'export function login(user: string, opts: { remember: boolean }): boolean {\n  return opts.remember;\n}\n' > ../moscow/src/auth.ts
printf 'import { login } from "./auth";\n\nexport const report = () => login("a");\n' > ../berlin/src/report.ts

cd ../berlin
status="$("$lk" status)"
echo "$status"
grep -q "R2 SIGNATURE_BREAK" <<<"$status" || { echo "smoke: expected the R2 clash" >&2; exit 1; }
echo "smoke: ok"
