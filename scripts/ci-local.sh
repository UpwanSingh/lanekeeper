#!/bin/sh
# Runs the CI workflow (.github/workflows/ci.yml) on this machine, for when GitHub-hosted runners aren't available
# (for example while the account's Actions billing is blocked). The Linux jobs run in Docker with act
# (github.com/nektos/act, `brew install act`), the macOS job natively in a fresh clone of HEAD, so local changes
# and node_modules don't leak in. Windows isn't covered. With --report, each result is posted to the commit as a
# GitHub status ("local-ci/<job>"), which the pull request shows; statuses don't use Actions minutes.
#
#   scripts/ci-local.sh [--report] [linux-check] [bench] [web] [macos-check]   (no job names: all four)
set -u
report=0
[ "${1:-}" = "--report" ] && { report=1; shift; }
jobs=${*:-linux-check bench web macos-check}
root=$(git rev-parse --show-toplevel)
sha=$(git -C "$root" rev-parse HEAD)
work=$(mktemp -d "${TMPDIR:-/tmp}/lk-ci.XXXXXX")
# act can't read a worktree's git config, so every job runs from a plain clone of HEAD.
git clone -q "$root" "$work/repo"
git -C "$work/repo" checkout -q "$sha"
status=0

post() { # job state description
  [ "$report" = 1 ] || return 0
  repo=$(gh repo view --json nameWithOwner -q .nameWithOwner)
  gh api -X POST "repos/$repo/statuses/$sha" -f state="$2" -f context="local-ci/$1" -f description="$3" >/dev/null
}

run() { # job command...
  job=$1; shift
  case $job in macos-check) where="natively on a $(uname -sm) host" ;; *) where="in a Linux container on a $(uname -sm) host" ;; esac
  echo "== $job ($sha)"
  post "$job" pending "running locally, $where"
  if (cd "$work/repo" && "$@") > "$work/$job.log" 2>&1; then
    echo "   passed"; post "$job" success "passed locally, $where"
  else
    echo "   FAILED, last lines of $work/$job.log:"; tail -25 "$work/$job.log"; post "$job" failure "failed locally, $where"
    status=1
  fi
}

# act's Ubuntu image, plus the Chromium the browser tests and Lighthouse need (GitHub's own image ships Chrome;
# CHROME_PATH points chrome-launcher at Playwright's Chromium, as there is no Chrome for Linux on arm64; act runs
# jobs as root, where Chromium only starts without its sandbox).
image() {
  docker image inspect lanekeeper-act:latest >/dev/null 2>&1 && return 0
  printf '%s\n' "FROM catthehacker/ubuntu:act-latest" \
    "RUN npx -y playwright@$(node -p "require('$root/apps/dashboard/package.json').devDependencies.playwright") install --with-deps chromium && printf '#!/bin/sh\\nexec %s --no-sandbox \"\$@\"\\n' \"\$(ls -d /root/.cache/ms-playwright/chromium-*/chrome-linux*/chrome)\" > /usr/local/bin/chromium && chmod +x /usr/local/bin/chromium" \
    "ENV CHROME_PATH=/usr/local/bin/chromium" |
    docker build -q -t lanekeeper-act:latest - >/dev/null
}

act_job() { # workflow job id, plus act flags
  image && act pull_request -W .github/workflows/ci.yml -j "$@" -P ubuntu-latest=lanekeeper-act:latest --pull=false \
    --container-architecture "linux/$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/')" \
    --artifact-server-path "$work/artifacts"
}

for job in $jobs; do
  case $job in
    linux-check) run linux-check act_job check --matrix os:ubuntu-latest ;;
    bench) run bench act_job bench ;;
    web) run web act_job web ;;
    macos-check) [ "$(uname -s)" = Darwin ] && run macos-check sh -c 'pnpm install --frozen-lockfile && pnpm check' ;;
    *) echo "unknown job: $job" >&2; status=2 ;;
  esac
done
echo "logs: $work"
exit $status
