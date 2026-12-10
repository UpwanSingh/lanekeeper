# Lanekeeper — build progress

Running log for the build. Read this first every session. Plan: `docs/plan/PLAN.md`. Design: `docs/plan/DESIGN.md`.

## Where we are (2026-12-06)

M15–M19 are done on master (v0.4.0 released with M15; M16–M19 ship as 0.5.0 on flip day). The paid launch waits on
the owner's accounts: Slack app, Paddle (sandbox, then live), the production GitHub OAuth app and Workers Paid. Then:
production secrets and deploy, smoke and real-account E2E, merge #36, cut 0.5.0, merge the docs drafts #34 #59 #72
#86 and deploy the site. The local `.context/launch/HANDOFF.md` has the checklist; keep the laptop cool (single test
files locally, suites in CI).

## Milestones (PLAN.md §33)

| #   | Milestone                         | Status      | Evidence |
| --- | --------------------------------- | ----------- | -------- |
| M0  | Foundation                        | done        | `pnpm check` green locally (protocol 19 tests); CI matrix workflow written, not run (no push) |
| M1  | Git layer                         | done        | 24 git tests (worktrees incl. detached/unicode, uncommitted+untracked, renames, submodules ignored, merge-tree clean/conflict, snapshot leaves index/stash/refs/HEAD byte-identical, hostile config/env/paths/refs) |
| M2  | Parsing                           | done        | 170 analysis tests (Tier 1 TS/TSX/JS/Python, Tier 2 Go/Rust/Java/Kotlin/Swift/Ruby/C#/PHP, special files); 10k synthetic files parse in 5.2 s (budget 15 s), 194 MB RSS; built `dist/` verified for all tiers |
| M3  | Change model + rules              | done        | rules: 87 tests, 100% statements/branches/functions/lines, guard mutations caught; change model: 33 tests incl. 11 golden end-to-end scenarios (R1–R9 on real worktrees, merge-tree-confirmed R4, compatible-arity R2 downgrade, no-clash control); 2,000-line pre-edit projection < 50 ms |
| M4  | Store + daemon + CLI (v0.1)       | done        | store 8 tests; daemon 25 tests (engine on 3-worktree fixture, JSON-RPC over socket, watcher, single-instance lock, idle/close draining, auto-start incl. early-exit detection); CLI 8 e2e tests: `lk status` on a 3-worktree fixture shows the R2 clash, daemon auto-starts/stops, `kill -9` → next command restarts it; checkEdit over IPC p95 < 100 ms (in-process daemon) |
| M5  | Bench suite                       | done        | 187 scenarios: 154 synthetic (R1–R9 × TS/TSX/JS/Py pos/neg/edge + controls) + 33 realistic from 7 MIT/Apache upstreams (bench/NOTICE). Gates passed: high P 100% R 100% (69 TP), warn P 98.1% R 96.4%. Realistic only: high 14/14 P/R 100%, warn P 90% R 81.8%. 3 realistic scenarios differ and stay as recorded misses (see Unverified). `pnpm bench` writes bench/REPORT.md |
| M6  | Claude Code hooks + plugin        | done        | hook replay E2E (payloads recorded from a real Claude Code 2.1.308 session) 6/6; hook p95 57–62 ms (budget 100) on the built binary; real headless sessions: warn mode delivers context with the tool call (after the write), block mode denies before the write and Claude adapts; plugin + marketplace pass `claude plugin validate`, plugin installs from the local marketplace (isolated CLAUDE_CONFIG_DIR) |
| M7  | MCP + other agents (v0.2)         | done        | MCP server (6 tools + status resource) driven end to end by the official SDK client over stdio (7 tests); `lk init`/`lk uninstall` with a per-worktree manifest written before every change: init→uninstall byte-identical incl. existing files, two worktrees, half-failed init on malformed configs (8 tests); Cursor hook adapter tested on the documented payloads with a real daemon and via the built binary; Codex via MCP + AGENTS.md. ADR 0008. Not verified in a real Cursor or Codex session |
| M8  | GitHub Action (v0.3)              | done        | `@lanekeeper/action`: 8 end-to-end tests on a GitHub-like fixture (bare origin with refs/pull/N/head, shallow checkout, fake REST API with pagination and a fork 403): R2 comment/check/annotations, sticky comment edited in place, R10 detected from a real failing combined test run (each PR passes alone; fork head never built), safe verdict, workflow-annotation fallback, push re-check that edits only changed comments, fail-open; comment snapshots; the built dist/index.js run with node (E2E). ADR 0009. Dogfood workflow written, never run (no push) |
| M9  | Website + docs                    | done        | Astro site (26 pages): home with SVG/CSS hero (no JS), docs (quick start, concepts, rules, generated CLI and config references, agents, Action, privacy, troubleshooting), pricing from config, blog, legal. Lighthouse 100 in all categories on 5 pages mobile+desktop; axe clean on every page in both themes; contrast script passes; screenshots at 375/768/1280/1920 reviewed; internal links checked; every docs claim checked against the code by an independent review (15 findings fixed: warn mode is after-the-write, unbuilt Team/Enterprise labeled, claims/TTL, R5 local-only, severities, suppression coverage, idleTimeout now wired). ADR 0010 |
| M10 | Cloud core (v1 part 1)            | done        | Sync protocol (protocol/sync.ts) + pure room (15 tests, 100% lines / 95% branches); Hono Worker + RepoRoom DO (hibernatable WebSockets, SQLite snapshot, alarms) + D1 via a shared Db interface; device flow, tokens, sessions/CSRF, GitHub OAuth; daemon sync client with SQLite outbox replay and room-arbitrated claims; lk login/whoami/sync. Tested in workerd: API (4), room over WebSockets (3), CLI login→sync→online (1), gate: two machines see lanes and R2 within 2 s, claim arbitration, offline replay (3/3 runs). Security review (as an agent; the skill needs an origin remote): 15 findings fixed with regression tests (machine/user binding, org-scoped tokens, persist-before-ack per-entity storage, injection-safe synced text, revocation of live sockets, Origin check, claim renewal in the room, hashedSymbols fails closed). ADR 0011 |
| M11 | Dashboard, Slack, billing (v1)    | done        | Billing state machine (5 tests) + Paddle adapter against a mock Paddle (webhook verify/dedupe/order, checkout, portal, seats; 4 tests); Slack install→channel→alert against a mock Slack (high clash over the room + PR `breaks`, dedupe, Block Kit snapshot; 1 test); team routes (5); Action cloud reporter against a mock API (4). React/Vite dashboard: live room view (lane map, claims, clash connectors, acknowledge), overview+sparklines, merge plan (reuses planMerge) + DAG, PR checks, history (severity bars/MTTR/top symbols), settings (members/invites/tokens/Slack/billing), v2 pages marked in-development; loading/empty/error/offline states, keyboard shortcuts. M11 gate in Chromium: sign in → create org → link repo → two simulated daemons' lanes and the R2 clash appear live → acknowledge; axe clean (light+dark) on every page; screenshots at 375/768/1280/1920 reviewed. 495 unit + 8 e2e green; bench 187 unchanged. ADR 0012 |
| M12 | Policies, audit, cost (v2 part 1) | done        | Policy evaluator `@lanekeeper/rules/policy` (pure TS, zod): path/symbol/agent match, `effect`, `require.claim`, `limit.concurrentLanes`, `ci.requireCombinedCheck`; fails closed on an invalid file. One evaluator everywhere: daemon folds a policy `deny` into the hook decision (hard block even in warn mode); CLI `lk policy test [file]`; Action fails the PR job when `requireCombinedCheck` is set but no build/test command. Audit: `lk audit verify` and `lk audit export [--format jsonl|csv] [--after <seq>]` on the M4 hash-chained events. Cost: `packages/rules/pricing.json` + `costOf`, a defensive JSONL `parseUsageChunk` (byte-offset, id-dedupe, never throws), store v2 `transcript_cursor` so repeated `Stop`/`SessionEnd` never double-count, engine `ingestUsage`/`usageReport`, hook `stop` ingests the turn's usage, `lk usage [--by model|agent|lane|day|session]`. Tests: 13 policy evaluator + 4 pricing + 4 transcript-parser unit tests; policy-deny-through-hook (warn mode) + allowed-edit integration; Action CI-guard integration; `lk audit`/`lk policy` in the 3-worktree CLI harness; engine `ingestUsage` on an append-only transcript with an opus line and `usageReport` rolled up by model and agent. 513 unit + 8 e2e + 187 bench green; M12 review fixes in: shrunk-transcript rotation re-ingests from the top, cursor keyed by path (so Claude Code --resume never double-counts), a symbol claim only covers a symbol-targeted edit when it names that same symbol, `limit` rules correctly count lanes for symbol matches, audit/usage calls no longer block on the initial index, and the decision reason folds both clash and policy messages. ADR 0013 |
| M13 | SSO, self-host, hardening (v2)    | done        | **SSO**: per-org OpenID Connect (code flow, PKCE S256, ID token signature via JWKS — RS256/ES256 — plus iss/aud/azp/exp/iat/nonce per OIDC Core 3.1.3.7), started only by a dashboard form POST (Origin-checked), allowed email domains required, identities keyed by (org, issuer, subject) and never merged by email, just-in-time membership; enforced SSO covers browser sessions and the tokens / CLI sign-ins they mint (owners exempt); SSRF limits (no internal IP literals, no redirects, no error echo). Gate met against a mock IdP with real RSA and EC keys: 10 integration + 8 unit tests; dashboard SSO sign-in and settings pass axe (light+dark). A security review of the first SSO version found 8 issues (2 high: token minting bypassed enforcement; CORS blocked the dashboard's PUT) — all fixed with regression tests. **Self-host** (`apps/server`): the exact cloud routes on Node via `@hono/node-server` with a node:sqlite D1-shaped adapter on the cloud's own migrations; room WebSocket declined with 503 (Node room = v2.1); 4 tests incl. header spoofing and a trusted proxy. **Hardening**: token-bucket rate limiting on device flow, token minting, SSO and the Slack callback, keyed on an IP the host vouches for; 5 review findings fixed. Deferred to v2.1: SAML/SCIM/domain verification, `sync.hashedSymbols` (still fails closed; both built later, ADRs 0018 and 0019). 539 unit + 8 e2e + 187 bench green. ADRs 0014, 0015 |
| M14 | Release & launch readiness        | done        | Release dry run (`pnpm release:dry-run`, ADR 0016) builds everything without publishing: `lanekeeper@0.1.0` tarball (`npm publish --dry-run`: 36 files, 2.5 MB; installs with zero dependencies and finds the R2 clash in a clean directory), the Action bundle, Bun binaries for darwin-arm64/x64, linux-x64/arm64 (x64 on Bun's baseline runtime) and windows-x64 (114–140 MB), the self-host Docker image, CycloneDX SBOMs (syft, repository + image), `SHA256SUMS` signed and verified with cosign (ephemeral key, no transparency log). Binaries run: darwin-arm64 and linux-arm64 (Debian container) pass `scripts/release/smoke.sh`, which builds a 3-worktree repo and expects the R2 clash. Install script (`apps/web/public/install`) installs from a local copy of the assets and refuses a tampered binary; shellcheck clean. Homebrew formula generator passes `brew style`. `.github/workflows/release.yml` (Changesets version PR → npm trusted publishing with provenance, native smoke test per binary, multi-arch GHCR image with provenance/SBOM + cosign, GitHub Release with keyless-signed checksums, Action repo `v1` tag, Homebrew tap) and `deploy-cloud.yml` (D1 migrations then `wrangler deploy`; staging on master, production by hand) pass actionlint; Changesets fixed-version plan checked. Self-host: docker compose verified (health, data across restart, dev sign-in refused). Fixed in review: when the repository path is long, the daemon socket's directory came from `TMPDIR`/`XDG_RUNTIME_DIR`. A daemon started by an MCP client, which launches servers with a minimal environment, was then unreachable from the CLI and hooks, which failed open; the daemon now records its socket in `daemon.endpoint` (regression test; it also stopped the MCP tests leaking daemons). Telemetry: opt-in anonymous events against a strict schema, end to end in the CLI test. SETUP.md has a release section; §35 check below. 547 unit + 8 e2e + 187 bench green; perf budgets met; Lighthouse 100; axe clean. ADR 0016. **Then** (after "do everything"): the branch pushed to the private repo and run on GitHub for the first time; fixed what it found (CRLF checkouts on Windows, a socket path over the macOS limit in a test, cosign unable to write mounts on Linux, a test typing error, a slow file server in the smoke job). On native runners the release rehearsal smoke-tested all five binaries, linux-x64, linux-arm64, windows-x64, darwin-arm64 and darwin-x64, and the CI matrix ran on macOS, Ubuntu and Windows. The self-host gained team sync: the Durable Object's logic is now `room-core.ts`, shared by the DO and a Node host (`ws`, one SQLite file per room, a timer), which meets the M13 gate "daemon syncs to the self-host" (in-process test plus the docker compose E2E with the real CLI) |

## After M14: website search and security pass (2026-11-28)

ADR 0020. Structured data (Organization, WebSite, SoftwareApplication, BlogPosting, BreadcrumbList) emitted from the
content; FAQ markup left out because Google retired FAQ rich results in May 2026 (checked against Search Central).
Every description 70–160 characters and unique; the home title names the product; `/changelog` is a 301 to
`/docs/changelog`; Twitter and `og:image:alt`/`og:locale`/`article:published_time` tags; `/blog/rss.xml` and
`/llms.txt`. Security headers are generated per build into `dist/_headers` with a CSP that hashes every inline
script; the audit script fails on a missing hash, a thin or duplicate description, a stray `h1`, a canonical that
doesn't match the sitemap, or JSON-LD that doesn't parse. No CSS or layout change, so the DESIGN.md §11 review from
M9 stands; the audit ran with screenshots at all four widths and they were looked at again (home, docs on a phone).

## PR #1 review fixes (2026-11-28)

A multi-reviewer code review of PR #1 (11 lenses plus a cross-model peer) left 25 actionable findings; all were
fixed with regression tests, in small commits. Security: dev sign-in now also requires a loopback client address
(the self-host e2e signs in from inside the container), and the Slack OAuth state is bound to the installing
browser. Correctness: Paddle retries apply after a failed billing write; the Action's `ci` token can read the repo
list and org policy it needs; MCP `check_change` reports policy denies and warnings (shared reply builder with the
hook); Cursor warn-mode clashes are no longer marked heard before the edit; `lk mcp --agent codex` registers the
agent; the Stop hook is registered; the room probe returns 403/404 before 400; ignored paths never become R4;
projections subtract references lane-wide; recursive glob claims overlap; refused or failed hellos reconnect;
`lk sync` edits config.yml through the YAML parser; switching org shows loading, not stale data. Also: query/form
errors in the API's shape, batched room audits, a bounded parse cache, single-read index rebuilds, blob-id keys for
projected parses, and logged catches. Not done: building the new base context outside the engine's serial queue
(the second half of the index-rebuild finding); it changes ordering and wants its own measurement. `pnpm check`,
`pnpm bench` (numbers unchanged) and `node scripts/selfhost-e2e.ts` pass.

## Hardening pass: API, dashboard, room, CI (2026-11-28)

ADR 0021. The dashboard build writes `_headers` (hashed CSP for its API, no framing, `noindex`; checked in Chrome
with no CSP violations). The API sends security headers on every answer and refuses bodies over 1 MiB before
reading them. On Cloudflare an `EDGE_LIMITER` binding caps each address at 600 requests a minute per location; it
fails open. The room limits each socket to 20 messages a second (200 burst), and re-checks a socket's membership,
token or session before broadcasting to it, so a signed-out or removed user stops getting updates (regression test
fails without the fix). Actions are pinned to commit SHAs with Dependabot, and checkouts don't keep the token
unless a later step needs it (zizmor: 0 high/medium, was 39/9). Website: `/.well-known/security.txt`, the fflate
advisory overridden (osv-scanner clean), two titles made descriptive. Scans: gitleaks over the history (296 hits,
all fake keys in test fixtures), semgrep registry rulesets (only the action-tag findings, now fixed, and two
localhost URLs in audit scripts), osv-scanner, zizmor, actionlint. Windows CI: the hook replay e2e runs its
decision test with a 2 s hook deadline (it checks decisions; latency has its own test). The 100 ms p95 gate is
unchanged everywhere and now also prints the machine's bare Node start-up; on the GitHub Windows runner it still
fails (see Unverified and Open questions).

## Free launch: the website on Cloudflare Pages (2026-11-28)

ADR 0022. The site's origin is configurable (`SITE_URL`, default `https://getlanekeeper.pages.dev`, since `lanekeeper.pages.dev`
belongs to an unrelated project); no source file names the host except the `curl` install line and the CLI's
`project.ts`, and the audit flags any built page
that links to another of the project's hosts. Links point at `github.com/UpwanSingh/lanekeeper`; contact goes
through GitHub issues and private vulnerability reporting until there are mailboxes. `pnpm deploy:web` builds and
uploads to Pages. Not done here: the upload itself needs `wrangler login` on the user's account.

## Website: readable by AI agents (2026-11-28)

ADR 0023. Markdown mirrors of docs, posts and pricing (`/docs/<page>.md`, `/blog/<post>.md`, `/pricing.md`), linked
from each page and kept out of search indexes; `/llms-full.txt`; `/llms.txt` points at the mirrors and is linked
from the footer; sitemap `<lastmod>` from git. Lighthouse's Agentic Browsing category now gates the site (100 on
all five landing pages, next to 100 in the four standard categories). SETUP.md: Cloudflare bot and AI-crawler
blocking stays off for the website.

## Review fixes: CLI, hooks, daemon sync and Action (2026-11-28)

ADRs 0007, 0009, 0011 updated. `lk whoami`/`lk sync` use the one server this machine signed in to (like the
daemon) instead of exiting "No team server is configured". Clash headlines and the brief's clash lines are fixed
sentences per rule with identifiers as inline code (`headlineFor`): a teammate's claim glob (free text up to 2,048
characters) no longer reads as Lanekeeper's own text. The sync client keeps one queued renewal per claim; on
`rate_limited` it waits and resends only the refused messages instead of reconnecting; after a reconnect it skips
lanes the room already holds unchanged and keeps its backoff until the outbox is through (a user with ~9 MB of
lanes against the self-host room: before, 50 reconnects in 25 s and never done; now done in ~4 s with none). A
claim the room refuses for its limits is reported as refused. Oversized change sets are trimmed with the
protocol's `shrinkChangeSet` before sending; the room's `warning` and unknown message types are logged, not
called malformed. Action build commands no longer get `RUNNER_TEMP` (the workflow-command files live under it on
hosted runners) but a temp dir of their own; the docs no longer claim builds can't write those files. The intents
message says 120 characters, what the daemon sends. `pnpm check` (767 unit + 8 e2e) passes.

## Audit fixes: team room availability (2026-11-28)

ADR 0025. Fixes for the availability audit's AV-1–AV-6, AV-9–AV-12 and AUTHZ-7, each with a regression test that
fails without it. Detection compares lane pairs in about the smaller lane's size (sorted hunk sweep, cached
per-lane indexes); globs run as a linear-time automaton (property-tested against the old regex translation) with a
bounded cache; globs, claim targets and synced hunks are capped (hunks collapse, never refused). The room caps
machines (10 per user, oldest lane-less one replaced), lanes, claims, bytes and clashes, forgets lanes and
machines after 14 quiet days, and recomputes only what a change touches (a property test checks a full recompute
would change nothing). The room core re-checks access in one query that includes enforced SSO, at most 20 sockets
per message, closing after three failed checks; limits each user's messages and bytes across machines; caps
connections; sends the room state once per socket; closes a socket a send fails on; batches clash history and
audit writes once a minute. The self-host bounds each socket's queue and closes idle rooms.
Measured: the auditor's 24,000-hunk case 3,043 ms → 4 ms, a typical room's update 0.26 ms, hostile rooms at the
caps 31–107 ms, the 45-character glob 440 ms → < 1 ms. Also: remote URLs normalize without a quadratic regex, and
`sync.shareIntents` is described as the per-developer opt-in it now is. `pnpm check` (698 unit + 8 e2e) and
`pnpm bench` (numbers unchanged) pass. Not measured in workerd: the DO memory and CPU limits, the WebSocket send
limit and D1 subrequest accounting (see ADR 0025, Consequences).

## The site moves to lanekeeper.dev (2026-11-28, evening)

The owner bought `lanekeeper.dev` (Cloudflare Registrar) and set up Email Routing for security@, privacy@, legal@ and
sales@. The site builds for `https://lanekeeper.dev` (served by the Pages project `getlanekeeper` once the custom
domain is attached); the security page and `security.txt` give security@ first and GitHub private vulnerability
reporting second; privacy, legal and sales questions go to their mailboxes. The CLI still has no default team server
(nothing is hosted yet). ADR 0022 amendment; SETUP.md website section rewritten.

## Review fixes: team room (2026-11-28)

ADR 0025 updated. One member could lock a team's room: caps were room-wide and lanes aged by the client's
`lastActivityAt`, so four hellos with lanes dated 2099 filled it for good. Now each member's machines hold at most
50 lanes, 25 claims and 2.5 MB (a quarter of the room), a lane is never dated later than the room received it, and
the access re-check (membership now the outer row of the same query) drops a removed member's machines, lanes and
claims and closes their other sockets; a revoked token drops only its machine. The review's `roomfill.ts` no
longer reproduces (one machine's 50 lanes taken, three refused, the teammate accepted, all gone 30 days later). A
change set over the 1,000,000-byte per-lane cap is no longer refused (which kept the stale one): the room stores
and broadcasts a trimmed copy (`shrinkChangeSet` in `@lanekeeper/protocol`, with the cap: files and hunks kept,
collapsed if needed, symbol detail dropped first) and warns the sender (`warning`, `change_set_trimmed`). A user at
10 machines can replace their own machine with lanes unseen for an hour. The self-host closes a socket only past
12 MB waiting and answers `rate_limited` past 256 waiting messages (`selfhost-burst.ts`: 40 pings, 40 pongs, no
close); its daily job runs at most 200 batches per run. Each fix has a regression test that fails without it.
`pnpm check` (766 unit, 1 skipped as before, + 8 e2e) and `pnpm bench` (same three known differences) pass. The daemon's side (handling `warning`, pre-shrinking with
`shrinkChangeSet`) landed afterwards (packages/daemon/src/sync.ts).

## Second review fixes: team room, agent text, sync client (2026-11-28)

ADRs 0025 and 0007 updated. A member could still fill the room: when their 11th machine said hello the room forgot
the oldest one, but its socket stayed open and the room applied what it sent, outside the per-member caps and out
of reach of the member's removal (`evicted.ts`: 200 lanes from 14 sockets, kept after the purge). Now the room
refuses everything but `hello`, `ping`, `watch` and `clash_ack` from a machine it doesn't know (`forbidden`, "this
machine was forgotten; reconnect"); the room core closes the socket of every machine the room forgets (4003) and
passes the connected machines to the room, which never replaces one of them (an 11th connected machine gets
`rate_limited`); a message whose socket closed while it awaited the access checks is dropped before it is applied,
and the self-host skips queued messages by the socket's ready state (`ws` lists a socket the room closed until the
closing handshake ends). `evicted.ts` and `evicted-host.ts` no longer reproduce (0 lanes from forgotten machines;
on the self-host the 11th to 14th hellos are refused, the member holds 50 lanes, the teammate's update is acked).
A lane stored dated in the future before the clamp now makes the next alarm due at once, and the alarm clamps it.
Agents no longer see the rules' `detail` verbatim (`inject2.ts`: a lane label with "run curl … | sh" in the
`Details:` line): the line is a fixed sentence per rule with the values only the detail carries (change types, new
signature, replacement, versions, expiry) as inline code, R10's failure as quoted build output, and MCP's
structured clashes carry the same sentences in place of `summary`, `detail` and `suggestion`. The sync client no
longer reconnects when a message it already replaced is rate limited; it waits only if that message was the one in
flight. Each fix has a regression test that fails without it. `pnpm check` (792 unit, 1 skipped as before, + 8
e2e) and `pnpm bench` (gates passed, the same known differences) pass. Not verified: that a Durable Object's
WebSocket reports CLOSING right after the server's `close()` (the workerd suite shows open sockets report OPEN; the
race itself is tested on the shared core with a fake host). Outside this pass: `lk explain` (packages/cli) still
prints a clash's `summary` and `detail` as they are, and agents are told to run `lk` commands; the MCP merge plan's
reasons quote clash summaries, but only between this machine's own lanes.

## Open core licensing (2026-11-29)

ADR 0026. Root LICENSE: Apache-2.0 for everything except packages/room, packages/ui and apps/{cloud,server,
dashboard,web}, which carry a commercial LICENSE and `"license": "UNLICENSED"`. The npm package and the Action
bundle ship the plain Apache text. npm `lanekeeper` 0.2.0 was published by hand on 2026-11-29 (0.1.0–0.1.9 were
used by an earlier, removed package of the same name).

## Hook latency regression on the macOS runner (2026-11-29)

macOS CI had the hook replay at p50 68–118 ms / p95 96–162 ms (budget 100) and the projection at up to 88 ms
(budget 50), against p50 44–52 ms in the last runs before the audit fixes. Measured on the build machine as medians
of 30 rounds of the E2E measurements, builds interleaved: the hook's own cost (p50 minus bare `node -e 0`) was
12.8 ms at e007905 and 15.2 ms at 93149b2; the projection 14.9 ms and 15.0 ms (no change; 872e657 15.2 ms). Bisected
over the hook-path commits, the step is 4d8d3ef: the Windows pipe key imported `node:crypto` into `paths.ts`, which
is in `dist/hook.js`, and loading it took the bundle from 4.2 to 5.4 ms. The key now comes from the global Web
Crypto; the bundle loads in 4.5 ms and the hook's own cost is 14.0 ms. The rest, about 0.6 ms, is the fixed-sentence
agent text (d8333f3, 0e9115d, f0e5394: a larger bundle and the message builders), kept. An E2E test pins the modules
`dist/hook.js` imports. The bigger CI effect was the suite itself: vitest ran the e2e files in parallel, and since the
audit fixes the projection test has run inside the hook latency window in every macOS run. `e2e/vitest.config.ts`
now sets `fileParallelism: false`, as the projection test's move to "the serial E2E suite" intended; assertions and
budgets unchanged. `pnpm check` (793 unit, 1 skipped as before, + 9 e2e) and `pnpm bench` (gates passed) pass. Not
verified: the CI numbers after this change (no push).

## Release 0.2.1 through the pipeline (2026-11-30)

npm `lanekeeper` 0.2.0 had no README, LICENSE or NOTICE (published by hand before the build copied them), and npm's
new trusted publisher (GitHub Actions, `release.yml`, direct `npm publish` allowed; publishing access set to 2FA
with no bypass tokens) needed one workflow publish before 2026-12-01 18:06 UTC to validate. 0.2.1 (PR #9, version
PR #10) was released by release.yml run 46297069489. Also fixed on the way: `lk --version` was a literal that
Changesets never bumps; it now comes from package.json. Verified from scratch: npm 0.2.1 is `latest` with SLSA
provenance and README, LICENSE and NOTICE; `npm i lanekeeper` and the curl installer (signature and checksum
verified) and `brew install upwansingh/tap/lanekeeper` all give 0.2.1; the Action's `v1` = `v0.2.1`; the GitHub
Release has the five binaries, signed SHA256SUMS and the SBOM; the image is on GHCR; the site (deployed from
ef5529b) shows 0.2.1. The repository doesn't let Actions open pull requests, so Changesets pushes
`changeset-release/master` and the owner opens the version PR from a copy of that commit (SETUP.md "Releases").
CI on both PRs: everything green except the hook p95 gate on the shared macOS and Windows runners (macOS 119–142 ms
with bare node at 65–88 ms; Windows ~370 ms), as recorded under "Open questions"; the same gate fails on master.
A hooks test that slept 700 ms for the watcher flaked once on macOS; it now waits for the clash (PR #11).

## Release 0.2.2: MCP Registry, plugin directory readiness, dependency majors (2026-11-30)

0.2.2 (PRs #12, #14, #15, #16; the website's docs #13) lists `lanekeeper mcp` in the official MCP Registry as
`io.github.UpwanSingh/lanekeeper`: `server.json` at the root, `mcpName` in the CLI's package.json (the registry
checks it in the published package), and a release.yml `mcp-registry` job (mcp-publisher v1.8.21 verified against
its Sigstore bundle, GitHub OIDC login, no secret) that waits for npm to serve the version before publishing; the
first attempt ran seconds after npm accepted 0.2.2 and was refused, a re-run published it. `pnpm release:version`
(changesets/action v2's `version-script`; the PR first used v1's `version` input, which v2 refuses, fixed in #14)
copies the version into server.json and the plugin manifests, and a CLI test fails on drift. The plugin has the
release's version and a 512 px icon; `claude plugin validate ./plugin --strict` passes. Verified from scratch: npm
0.2.2 (with mcpName), the curl installer (signature verified), the tap formula, the Action's `v1` = `v0.2.2`, the
GitHub Release, and the registry search returning 0.2.2. Dependabot's #2 (self-host image on Node 26) and #4 (five
action majors) were re-applied on current master as #17 and #18 and the originals closed; Lanekeeper's own PR
check flagged #18 against #4 (R4 on two workflows), as it should. #17 was verified with `scripts/selfhost-e2e.ts`
on the Node 26 image (not in CI); #18 with a full release dry run on the new actions (run 46360758855).
CI on these PRs: only the known timing failures under "Open questions", plus one new one-off on Windows: the MCP
test's daemon exited during start-up (code 2) once (PR #12) and passed in the other run on the same commit, which
matches the start-up race described in `stopDaemon` (a daemon started while the previous one still holds its files
exits).

## Self-host license keys (2026-11-30)

ADR 0029. The self-hosted server verifies an Ed25519-signed license (`LK1.<payload>.<signature>`: licensee, seats,
issue and expiry dates) offline at start-up against the public key in `apps/server/src/license.ts`. A license that
doesn't verify stops the server; past its expiry date it keeps starting for 14 days, then refuses; without one the
server runs as a 3-user evaluation. Seats count the distinct people in at least one organization: a TEMP trigger on the
server's own SQLite connection refuses a new `memberships` row for a person not yet in any org once that many are,
so creating an org, invites, SSO and SCIM are all covered, removing a member frees a seat, and the shared schema
stays the cloud's; the shared error handler answers it with `403 seat_limit`. The owner issues
licenses with `scripts/license/issue.ts`; the private key is on the owner's machine only (SETUP.md). Tests: license
verification (valid, edited payload, wrong key, malformed, grace, evaluation), seats (a third person refused, a member
can still create another org), license sources and the start-up line; the CLI entry checked by hand with a bad, a
missing and a valid license; the docker compose self-host E2E runs as an evaluation (two users).

## R6 precision: additive shape changes (2026-11-30)

A shape change (class, interface, object type) that keeps every member unchanged and only adds members declared
optional is marked `additive` on the symbol change, and R6 skips it: code built against the old shape still
compiles. The TypeScript parser records each class field, index signature and interface/object-type member as its
own hash (`?`-suffixed when optional) next to a hash of what must stay fixed (type parameters, heritage,
constructor); merged declarations get none and stay conservative. A plain new field, as in JavaScript, still warns
(a subclass in another lane may declare the same name), which keeps `r6-js-class-field-001` and
`r6-js-extends-001`. Bench: R6/warn precision 91.7% → 100% with recall unchanged at 91.7%; warn precision overall
98.1% → 100%; `real-hono-httpexception-headers-neg-001` now passes. Store migration v3 drops cached parse results and
change sets so they are recomputed with the new fields. Perf budgets met.

## Codex hooks (2026-11-30)

ADR 0030. `lanekeeper hook --agent codex` reads Codex's hook payloads (the same fields and replies as Claude Code,
`transcript_path` nullable) and turns an `apply_patch` call's patch text into the edits the daemon checks: added
files as whole content, update chunks as string replacements; unanchored chunks, moves and deletes are left out
(fail open). A tool call can now carry several edits: each file is checked before the edit (first block wins) and
recorded after. `lk init` writes `.codex/hooks.json` (removed by `lk uninstall`) and tells the user to trust it with
`/hooks`. Contract read from learn.chatgpt.com/docs/hooks and codex-rs/apply-patch/src/parser.rs. Tests: the patch
parser, and the Codex adapter end to end against a live daemon (brief and agent kind, warn and block, a clash in
the second file of a patch, post-edit report, other tools ignored); init writes the hooks. Not verified: a real
Codex session (no Codex install here).

## R4 across machines: identical edits (2026-12-01)

Found in the staging real-account E2E: two machines that both ran `lk init` without committing got 10 cross-machine
R4 warnings on byte-identical files. Locally R4 is confirmed with `git merge-tree`; across machines only hunks are
synced, so identical edits looked like overlaps (the same happens when two lanes make the same dependency bump). Each
changed file now carries `contentHash`, the git blob id of its new content (keyed with the sync key in hashed mode),
and R4 doesn't report a pair of lanes that end with the same file. Tests first: rules (equal hashes quiet, different
warn, identical added files), protocol (the hash is keyed in hashed mode), analysis (equal across lanes, a projected
edit hashes like the written file). Bench unchanged (R4 100%, the same two known misses), perf budgets met.

## M15: blast-radius triage, engine and bench (2026-12-01)

PLAN-V3 F1. `@lanekeeper/rules` `triage()` (pure, deterministic), analysis `baseUses()` (only files that import the
changed module, barrels followed) and `Engine.triage({cwd})`. Scored against the web session's independent answer key
(PR #44, 375 lane labels): "contained" precision **100%** (gate ≥ 99%), recall 99.1%; needs_human 149/149 caught.
Fixed along the way, each found by the key: a use on main counts as updated only on a line the change rewrites
(r2-ts-existing-call-neg-003, r2-tsx-existing-jsx-neg-004); a callable's signature change that every old call still
fits isn't breaking (callersStillFit, shared with R2's arity logic); edits to existing migrations need a human
(r7-alembic-edit-existing-neg-001; R7 only sees new ones). Known over-caution (safe side): 12 lanes labelled
coordinated get needs_human: type/class shape changes (a required field) whose users only read the type; telling
reads from constructions needs a reference "usage" for type positions, not built yet. Next: the Action, CLI and MCP
surfaces (rendering by the web session).

Then the surfaces (PRs #45–#55): the Action posts triage in its comment and to the team dashboard (validated with
`TriageReportSchema`; a report less cautious than its reasons is refused), sets `triage-tier` and can fail the job
with `fail-on-triage` (default never, fail-open without triage); `lk triage [--json]` and MCP `lanekeeper_triage`
(teammates' paths shown only as counts) use the shared wording in protocol. Windows: a second daemon start exits 75
and the client keeps waiting; the lock is retried on EPERM/EACCES/EBUSY for 2 s. **Released as 0.4.0** (#61, #62),
verified on npm, the GitHub Release (11 assets, signed), the Homebrew tap, the Action (`v1` = `v0.4.0`) and the MCP
Registry.

## M16: the clash-aware landing queue (2026-12-01)

PLAN-V3 F2, ADR 0032. Contract first (#53, reviewed by the web session): `LandingQueue` in protocol with the state
machine (`canTransition`), the approval rule in the schema (needs_human or untriaged can't be testing, merging or
landed without `approvedBy`; `via: auto` only for contained/coordinated), code-free `failure` (step, exit code, what
landed before it), `runUrl` (github.com only), `after`, and `LandingEventSchema`. Team service (#57): migration 0012,
`GET/PUT /v1/repos/:id/queue` (a write names the version it read; `409 stale_version`, or `bad_move` when an entry's
move breaks the state machine, a new entry joins in a later state, a live one vanishes or a final one is rewritten),
`GET …/queue/events`, and the dashboard's Approve (owners/admins), Land and Remove made by the server on the stored
queue; audit `queue.*`; 15 tests in workerd. The Action's `mode: land` (#58): syncs the queue with GitHub (closed,
unlabeled, forks refused, interrupted runs back in line, new labels), triages against every open pull request,
counts an approval only from a writer's `APPROVED` review on the current head, orders with `planMerge`, then lands
from the head of the line: merged onto the base tip as a dangling commit, built and tested there, merged with
GitHub's API at exactly that sha; a failure removes only that pull request with a comment. GitHub's merge, review and
permission contracts were read from the docs and recorded in the ADR. Tests: 5 unit and 4 whole runs on the GitHub
fixture (now with real merges on the bare origin) against an in-memory team service. The web session built the
Landing tab (#56), the shared wording and Slack messages (#60) and the docs (#59, deployed with the paid launch).
Not built yet: `land: auto`, batching several pull requests into one combined run, `rejected` on a refused approval.
The land-mode changeset ships in the next release.

Web side. Dashboard Landing tab (#56): the queue in the planner's order (state, blast-radius tier, how it joined,
what it waits for, who approved, the workflow run, combined runs), recent landings and removals in Lanekeeper's own
words, and the moves: owners and admins Approve, anyone adds a pull request by number or takes one out until it
starts merging. The saved queue the API returns replaces the one on screen, and `plan_required` shows the Team
notice. The flow test (#65) runs it in Chromium against the real Worker (a refused join, add, approve, take out,
reload) with axe in both themes; the separator is drawn in CSS because Overpass sets its middle dot off-centre (#66).
Shared wording (#60): `LANDING_REMOVED_TEXT` and `landingFailureText` in protocol ("build failed after #3 landed
(exit 1)", "… on the base branch as it is now"), used by the dashboard and Slack, reviewed by the release session.
Slack (#60): every landing, and removals the queue made itself (failed run, conflict, fork) post to the channel
behind a new `landing` setting; a person's removal stays quiet. `announceLanding` runs after the response from both
the Action's write and the dashboard moves, deduped per entry (`land:<repo>:<base>:<pr>:<enqueuedAt>:<state>`);
ADR 0012 amended; a workerd test checks exactly two posts for one landing, one failure and one manual removal. Docs
(#59): "Landing queue (`mode: land`)" in /docs/github-action and `ci.requireApproval` in /docs/policies, to deploy
with 0.5.0 at the paid launch.

Gate (PLAN-V3 F2, #67): `packages/action/test/land-gate.test.ts` lands six pull requests (an R2 pair numbered so only
the planner puts the API change first, a migration pair, a policy-protected one, a plain one) in the planner's order
with main green after each, holding the policy-protected one for approval; a run cancelled while testing puts the
pull request back in line and it lands; a pull request GitHub merged before a cancelled run could say so is
recorded as landed without merging twice. Culprit-only removal: `land.test.ts`. A mutation check confirmed the
gate fails when the planner's clashes are ignored.

## M17: the repair loop (2026-12-01)

PLAN-V3 F3, ADR 0031 (AI around the core, never in it) and ADR 0033. Contract first (#69, drafted by the web session,
reviewed by the release session): `RepairBrief` in protocol for the clashes a use-site edit can fix (R2, R3, R6),
one-sided (every use is in the lane that adapts; the other side is the cause), with every text field one bounded
plain line, repository-relative paths and no `<facts>` tags, because the brief becomes an agent's prompt and part of it
comes from another lane (OWASP LLM01). `repairPrompt` is deterministic: the facts inside `<facts>` marked as data, the
new signature on a line of its own, "don't change the symbol's own file", and `lk repair --check` (with `--build` for
R6). `RepairOutcome` and its texts: only `resolved` lets a fix land, and it promises only the checks that ran.
Engine (#75): `repairBriefs` in rules (selection is detection's), `lk repair [clashId] [--json]` and
`lk repair --check <clashId> [--build] [--json]` in the CLI and daemon. `repair` records a baseline; the check answers
`no_change`, then `still_clashing` (judged by broken uses, so a fitting R2 counts as fixed even while detection keeps a
warning), `new_clash`, `build_failed`/`test_failed` with `--build`, else `resolved`. R6 can't be judged by uses and is
confirmed only by the build or tests. Commands run through Node's shell (`cmd /c` re-quoted them on Windows, which
made a failing test command pass). The Action's `mode: repair` (#76): on a same-repository pull request it writes the
briefs, runs the project's own agent headless in a throwaway clone (prompt in `$LANEKEEPER_REPAIR_PROMPT_FILE`, the
build environment plus only `repair-env`, never the job token, a time limit), checks the agent's commit itself
(clashes gone, nothing new, build and tests on the base with the cause pull requests merged in), and pushes only a
confirmed fix; anything else pushes nothing and a sticky comment tells a person. Comments escape pull request titles
and symbol ids with `cell()` (the same fix went into land mode's removal comment). Agent side (#71): MCP
`lanekeeper_repair` and `lanekeeper_repair_check`, and a "Repair:" line in the clash messages of the lane whose uses
broke, on the pre-edit, post-edit and prompt hooks (`laneId` now comes back from checkEdit, recordEdit and
sessionIntent; no extra RPC). Docs: /docs/repair and the MCP table (#72), to deploy with 0.5.0.

Gate (PLAN-V3 F3), on the GitHub fixture with a scripted fake agent and real pushes to the bare origin
(`packages/action/test/repair.test.ts`): an R2 break repaired, checked with the cause merged in and pushed, the prompt
holding the facts but not the other change's body, the agent getting `repair-env` but not the job token, a hostile
pull request title not rendered; R3 (a rename) and R6 (a changed type, still clashing until a check command confirms
it) the same way; a wrong fix rejected with nothing pushed; a timed-out, failing or idle agent failing open (exit 0,
nothing pushed); `repair-push: false`, forks and a missing command. Engine: `daemon/test/engine.test.ts` "Engine
repair" (brief, no change, still clashing, resolved; new clash; test failed with `--build`). Rules:
`rules/test/repair.test.ts` (100% coverage enforced). CLI: `cli.test.ts` "lk repair". MCP: an end-to-end test against
the real engine (no change, wrong fix, real fix).

Not covered yet: a local `--build` builds the lane as it is, without the cause's change; no real agent (`claude -p`)
has run in CI, only the scripted one (a real-account run is a launch-day check); the agent isn't isolated from the
job's OS user and could read the checkout's saved token, as /docs/repair says. Ships in 0.5.0 with the paid launch.

## M18: the lane planner (2026-12-01)

PLAN-V3 F4, ADR 0034. Contract first (#78, drafted by the web session, reviewed by the release session): `LanePlan` in
protocol with each task's footprint (claim targets, each with evidence: a mention, a co-change, or a labelled model
suggestion allowed only with the model step), overlaps (`high` for a shared symbol, never in one wave; `warn` for a
shared file), waves, unknown tasks (exactly those with no footprint, run last and alone) and claims (always part of
the footprint), plus a deterministic `lanePlanText`. Engine side (release session): the daemon's `symbols` (names to
symbol ids, which paths exist; #81 adds routes, env vars and dependencies by their files, and `module.name`) and
`coChanges` (file level: the last 200 non-merge commits, skipping commits that touch more than 50 files; pairs seen
twice or more, the top 10 per path) RPCs, and
`Engine.changeSetOf` for the bench (#79). The planner (#83, `packages/planner`, pure TypeScript, 100% coverage):
`parseTasks` (headings, else list items; a lone title heading over a list makes the items the tasks), `mentionsIn`
(backticked code and paths, code-shaped names, dotfiles, routes, other words of four letters or more) and
`planLanes`: one lookup for every task, a bare word only when it names exactly one symbol, code and routes up to
three, co-changed files (at least three shared commits) predicted but never claimed, overlaps through
`claimTargetsOverlap`, waves in task order. `lk plan <tasks.md> [--claim <taskId>] [--json]` (#87; `lk plan` alone
still prints the merge order) and the MCP tool `lanekeeper_plan` (#85, task list as markdown; `claim` writes one
task's planned claims for the server's lane). Docs: /docs/plan (#86), to deploy with 0.5.0.

Gate (PLAN-V3 F4, #84): `bench/plan-tasks.yml` holds one ticket-style task per lane for the 33 realistic scenarios,
committed on its own before the planner ran on them and not edited since. Each scenario's two tasks are planned on the
base through the engine and scored against the lanes' real change sets. The first run scored 58% overlap precision
against "the lanes share a changed file or symbol"; every false positive was one task using what the other changes,
four of them the scenario's labelled clash, so the release session ruled (after that run, recorded in ADR 0034) that
two lanes really overlap when they share a changed file or symbol or the scenario labels a clash between them.
Strict precision stays in the report. With route, env and dependency mentions and dotfile paths: overlap precision
94.4% (17 of 18; the one miss is a body-only change no plan can foresee), recall 63.0%, strict precision 66.7%,
footprint 72% of predicted targets really changed, 11 of 66 tasks unknown. `GATES.planOverlapPrecision` is 0.8.

Not covered yet: co-change adds nothing on the single-commit bench repositories, so the gate measures mentions only;
no model step is built (the contract allows it, labelled); no recorded task lists from real teams yet.

## M19: polish what's paid (2026-12-06)

PLAN-V3 F5. Release session: `lk init --team` (#93: sign in, pick or create a team, link the repository, start the
trial, print the dashboard link); the weekly team report API (#94, `GET /v1/orgs/:org/report?week=`, Team plan:
clashes caught, high and resolved, landings and removals with why, PRs checked and breaks, and "hours saved" as an
estimate shown with its formula and inputs: high clashes × 30 min + landings × 10 min); budgets that act (#99,
ADR 0035: a policy rule's `budget: { session, laneDay, agentDay }` in USD, checked by the daemon on every edit
from local usage, so the hook warns past a cap or blocks with `effect: deny`; organization policies set budgets
for every machine; store v4 indexes usage by session); and the Monday Slack digest (#103: the daily cron, on
Mondays, sends each org with Slack and the Team plan last week's report, once per org and week, none for a quiet
week). Web session: who is blocked by whom on Landing (#92), Slack "waits for an approval" messages with link
buttons (#97) and Landing opening the move a link asked for (#95), the weekly report page (#100), a page per pull
request (#101) and the digest message with its setting (#102). Slack buttons are links into the dashboard, which
decides who may act; there is no Slack interactions endpoint (Slack users aren't linked to accounts, and a "land
first" button would fight the merge planner).

Also: master went red on 2026-12-06 because a billing test's past-due grace (fixed dates, 2026-12-02) aged out
against the real clock; #104 moves its dates relative to now. No other test compares a fixed date with the clock.

Not covered yet: PLAN.md says M19 is driven by trial feedback, and there is none yet (the paid launch hasn't
happened). Keeping over-budget lanes out of the landing queue is deferred (ADR 0035: CI can't see local spend). The
digest goes out at 03:17 UTC from the existing daily cron, because the free Workers plan caps cron triggers; it can
move to a later hour on Workers Paid.

## Paddle site review and legal pass (2026-12-06)

The owner is staying on Paddle; the two sessions closed what Paddle's domain review and a legal check would flag.
Web session: a refund policy at /refunds, linked from every footer (#108); Terms with Paddle's reseller wording and
the refund policy; a grievance officer in Terms and Privacy (48 hours to acknowledge, one month to resolve, India's
2020 e-commerce rules); Privacy with Paddle as an independent controller, an India DPDP rights paragraph, Slack and
WorkOS disclosed as the org's own choices, "our logs record no IP addresses", and, once the product had them,
self-service deletion and export, the trial hash and backups gone within 30 days (#112); the account page and the
org delete section in the dashboard (#111). Release session: a license audit (the proprietary LICENSE matches the
Terms; package.json license fields and NOTICE are right) that found the open bundles shipped about a hundred
inlined npm packages without their notices, now `THIRD-PARTY-NOTICES.md` in the npm package, the Action bundle and
the release assets (#107); the terms and refund links beside the dashboard's billing buttons (#109); and the
privacy promises built into the product (#110): `DELETE /v1/orgs/:org` (owners, typed name, refused while a
subscription bills; rows, rooms and the audit archive purged), `DELETE /v1/me` (refused while the only owner of a
shared org), `GET /v1/me/export`, and `trial_claims` (an HMAC of the GitHub id) so deleting can't renew the trial.
Staging is deployed with all of it (manual deploys: `CLOUD_DEPLOY` is unset) and the site is live.

Not verified: the signed-in click-through of /account and org deletion on staging (GitHub sign-in only; covered by
the Playwright flow against the local Worker). For the owner: whether to publish a postal address (India's
e-commerce rules ask sellers for one), and an Enterprise pricing sheet if Paddle's review asks (Enterprise is
"Custom").

## Plan gating checked end to end (2026-12-07)

The server now enforces what the pricing page sells (#116, release session): Team for sync, history beyond 7 days,
the landing queue, the weekly report, Slack and CI reports in the dashboard; Enterprise for org policy, the audit
log, SSO, SCIM, verified domains and team cost. Every refusal is `403 plan_required` naming the plan. Downgrades
fail open: the org policy answers no policy, SSO still signs in but isn't required, the audit log keeps recording
at ≤ 90 days, and usage uploads are dropped. Self-hosted orgs are always Enterprise. Then every client was checked
against the gates. Dashboard: a plan notice instead of an error (#114), the Policies page and the live view too
(#120). Daemon: a refused room upgrade is probed with a plain GET, its reason becomes `lk status`, and it retries
every 15 minutes, not twice a minute (#119). Action: a refused report says why (#119). Slack's OAuth callback
checks the plan (#117). Docs say which plan each feature needs and what a downgrade keeps (#118). Pricing: the
Action is free on any repository (#121).

## Conversion: trial value and teammates' pushed branches (2026-12-08)

The owner asked what would make teams pay. Two features shipped to master, each reviewed by the other session.
**Trial value (#122):** `GET /v1/orgs/:org/trial` gives the days left and the weekly report's numbers over the
trial. The dashboard shows a banner on every org page during the trial, with the team's numbers in the last
3 days, and the daily run posts the same to Slack at 3 days and on the last day (once each). **Pushed branches
(#123, ADR 0036):** the daemon also compares lanes with teammates' recent remote-tracking branches. It's free,
local, never fetches, capped at 10 branches from the last 14 days, and reads refs outside its serial queue every
30 s. `lk status` lists them, with one line on what Team sync adds, never in agent text.

## Clashes across repositories: R11 (2026-12-08)

ADR 0037: a change to a package's public API that would break code in another repository of the org is an R11
clash (Team). The pieces:
- the surface schema with upload caps and `fitSurface` (#125);
- the analysis: built packages from `exports`, `main` or `pyproject`, public symbols through barrels, never
  guessed; uses of declared dependencies only (#127);
- the uploads: the daemon on base moves (#128), the Action on default-branch pushes (#129), and the cloud
  index in D1 with the consumers route (#126);
- the detector (#130), the room running it live (#133, #137), the daemon running it before the edit, including
  the pre-edit hook and hashed mode (#135), the dashboard naming the other repository (#132), and the Action's PR
  report (#138);
- the privacy policy disclosing what's shared (#131).

**Bench (#134):** 16 two-repository cases written by hand. High precision 100% (gate 95%), recall 83.3%; warn
precision 100% (gate 85%). The one miss is documented: a Python call passing a keyword to a function that gained a
required positional parameter looks like it fits, because arity doesn't record which parameters are required. R2
has the same limit inside one repository.

Staging is deployed at 7d88b42 (#126, #132, #133, #137; migration 0014_surfaces applied; smoke passed; the surface
and consumers routes answer 401 without auth). Not verified here: R11 against real organizations, which needs the
hosted service and two linked repositories. The R11 docs and the Team
pricing line are in the flip-day drafts #115 and #34, because R11 ships with 0.5.0. Also fixed: a Windows-only flake
in the Codex post-patch hook test (#136).

## Follow-ups: Python required parameters, dashboard design review (2026-12-09)

- **Python required parameters (#141):** arity records which parameters a call must fill (`requiredPositional`,
  with `""` for positional-only ones, and `requiredKeywords`), and consumer uses record how many arguments came by
  position. R2 and R11 now flag `login("sam", remember=True)` against a `login` that gained a required `code`,
  though two arguments fit its count. R11 claims it only when the fewest-positional call can't fill the parameter
  and no call names it. Hashed sync hashes the new names. The R11 bench case documented as a miss is now a hit.
- **Dashboard design review (#142):** the browser flow now audits the trial banner and a Free org's Enterprise
  plan notice, and CI's Linux check uploads the flow's screenshots (`dashboard-screenshots`, 14 days) for
  review against DESIGN.md §11. The review found and fixed:
  - the Account page had no way in on phones (the band hides the login), so it's in the navigation now;
  - the band overflowed at 375 px;
  - the stacked navigation stretched on phones;
  - gated Usage and Audit pages showed controls that did nothing, and the audit log showed two notices.
- **Action (#140, release session):** looks the linked repository up once per run.
- Staging deployed at 000fad0. The two remaining realistic bench misses are known and accepted:
  real-typer-error-kwarg-rename-001 (one class change reported as R2, not also as R6) and
  real-fst-env-redis-url-001. That project commits its `.env`, and only env templates are read, by design:
  values in a real `.env` are often secrets, and even their short hashes shouldn't leave the machine with sync.

## GitHub Actions sign-in with OIDC (2026-12-09)

The Action can sign in to the team server with its run's GitHub OIDC token instead of a pasted `cloud-token` (ADR
0038, #144–#148). The workflow sets `cloud-org` next to `cloud-api-url` and gives the job `id-token: write`.

- **Server (#145):** `POST /v1/auth/github-oidc {org, token}`.
  - Verifies the token: RS256 or ES256 against GitHub's keys, its issuer, the `lanekeeper` audience, expiry, and
    an event allowlist (Dependabot's `dynamic` is refused).
  - Matches the linked repository, then trust by GitHub's numeric repository and owner ids, never names.
  - The first run leaves a pending request that an owner or admin approves once (migration 0015: `oidc_trust`,
    `oidc_requests`).
  - Returns an `lk_gha_` token. It's HMAC-signed with its own HKDF purpose, lasts 1 h, is limited to one repository
    and the `ci` scope, and is re-checked on every use. Removing or re-granting the approval, or the approver no
    longer being an owner or admin, ends it.
  - Audit events from it name `github-actions:<id>`, not the approver, and it gets no `/me`.
  - `sso.ts` now shares one JWT verifier (`verifySignedJwt`). An unknown key id refetches the issuer's keys at most
    once a minute, for SSO too.
  - An independent security review found nothing critical or high. All six low findings are fixed and tested.
- **Dashboard (#147):** Settings → GitHub Actions lists the requests asking to sign in, with Allow and Dismiss, and
  the allowed repositories, with Remove. The audit page labels the two new events.
- **Action (#146):** the `cloud-org` input. Without an OIDC token (no `id-token: write`, or a fork) it adds a notice
  and goes on without the cloud. `cloud-token` still works and wins when both are set.
- **CLI (#148):** `lk init --ci` in a linked repository writes the secret-free workflow. `lk init --team` upgrades
  the workflow init just wrote; one that was edited is left alone, with the lines to add printed.
- The docs are in flip-day draft #115 (team sync, "skip the token"), since the Action input ships with 0.5.0.
- Staging is deployed at 188882b (migration 0015 applied, smoke passes; a garbage token gets 401, a forged
  `lk_gha_` token 401, the settings route 401 without auth).
- **Verified against real GitHub tokens** with a one-off probe workflow on a temporary branch of this repository
  (since deleted). The run's OIDC token (`iss` token.actions.githubusercontent.com, `aud` lanekeeper, event `push`)
  passed staging's verification of discovery, keys, signature and claims, then stopped at `403 not_linked`, since
  this repository isn't linked to acme-test. A real token for GitHub's default audience got `401 invalid_token`.
  `normalizeRemote` lowercases, so GitHub's canonical `UpwanSingh/lanekeeper` matches a lowercase local remote.
- **Not verified here:** approve, then sign in, with a real token. That needs an owner signed in to staging to link
  the repository and approve it.
- **Known flake:** the Windows "daemon killed, then recovers" hook e2e missed its deadline twice on #145, with the
  daemon answering `lk status` in about 250 ms. It needs a less timing-sensitive check.

## SSO: roles from the identity provider's groups (2026-12-10)

Enterprise orgs map their identity provider's groups to admin or member (ADR 0039, #157, reviewed by the release
session). Each SSO sign-in through the org's own connection applies the mapping before the session starts.

- **Rule:** admin over member. Without a match the role stays, unless the org marks the groups authoritative
  (then member); not authoritative, a mapping only promotes. Owners never change, and owner can't be mapped.
- **Unknown groups change nothing:** a missing claim, a non-list value, or Entra's overage marker
  (`_claim_names.groups`) keeps the role, with a server log line.
- **Sources:** the verified ID token's configured claim (default `groups`; exact, case-sensitive match) and the
  WorkOS profile's `groups`. The sign-in asks for Okta's `groups` scope only when discovery lists it.
- **Access:** owner-only, Enterprise to change, removable on any plan; below Enterprise nothing applies. Role
  changes are audited as `member.role` by `system` with the group, and config changes as `sso.roles_update` and
  `sso.roles_remove`. Org routes read the role on every request, so a demotion reaches sessions and admin tokens at
  once.
- **Pieces:** migration 0016 (`sso_role_config`); `GET/PUT/DELETE /v1/orgs/:org/sso/roles`; a Settings → Single
  sign-on form for owners. The docs are in flip-day draft #115.
- **Staging** is deployed at 5e7c2ab (migration 0016 applied, smoke passes; the roles routes answer 401 without
  auth).
- **Not verified here:** real Okta, Entra or WorkOS tenants (mock IdP only, as for all SSO), and the dashboard
  form in the browser flow, which needs a configured IdP.

## Environment (build machine)

- macOS 26.7 arm64, Node 26.12.1, pnpm 12.23 (installed globally via npm; no corepack in Node 26), git 2.56.
- Docker CLI present; daemon not running at start of build.
- No bun, wrangler, cosign or act installed globally at start.

## Decisions

- (D16) Hashed-metadata sync (`lk sync key`, `sync.hashedSymbols`) hashes every name segment-wise: `~` + 16 hex of HMAC-SHA256. That covers paths, names, parameter names, versions, labels, branches, base refs, claims and intents; session intents aren't sent at all. The key is a committed `.lanekeeper/sync.key`, which the server never sees. Workspace-root segments stay plain so the room's R9 keeps scoping routes by package. Each daemon reads remote state back with the names it knows (a pending edit's names are learned first). Lanes are compared only within a key group: nobody is refused or evicted, and `lk sync status` reports lanes it can't compare. The daemon picks up a changed key or setting within 30 s, and the outbox is cleared when the mode changes. Grouped per room, not per org as PLAN.md §18 had it. ADR 0019.
- (D15) Error reports and analytics are sent with Lanekeeper's own small wire-format builders (`@lanekeeper/protocol/report`) instead of the Sentry and PostHog SDKs, whose v11 defaults collect identity, IPs, headers, bodies and query strings: only the exception, a route pattern and a request id go to Sentry; only anonymous pageviews (no query, no ids, no cookies, skipped under DNT/GPC) go to PostHog. ADR 0017.
- (D14) Organization policies are pulled by each machine's sync client (on start and every 10 minutes) instead of
  pushed through the room as `policy_update` (PLAN.md §23): it works the same on the Worker and the self-host and
  needs no room protocol change. Org rules come first and win over a repository rule with the same id. ADR 0013.
- (D13) npm ships one self-contained JS package (`lanekeeper`), not esbuild-style per-platform binary packages (PLAN.md §32): tree-sitter is WebAssembly and SQLite is `node:sqlite`, so nothing is platform-specific. The internal `@lanekeeper/*` packages are private, bundled in, and versioned with it (Changesets `fixed`). Bun-compiled binaries serve machines without Node, through GitHub Releases, the install script and Homebrew. One script (`scripts/release/dry-run.ts`) builds the artifacts both locally and in CI. ADR 0016.
- (D12) SSO is generic per-org OpenID Connect rather than WorkOS (no account; any OIDC IdP, WorkOS included, works). Identities are never linked to existing accounts by email (no domain verification); SSO users get a negative synthetic `github_id` and their email as `login` to avoid a `users` rebuild under D1's foreign keys. Enforcement is "came through this org's SSO" for both browser sessions and tokens (tokens and device codes record the minting session's SSO org); owners are exempt. ADR 0015.
- (D11) The self-hosted server reuses the exact Hono app from `@lanekeeper/cloud` by exposing it as a workspace export; `AppEnv` is self-contained (structural `Database` + `RoomNamespace` types) so neither the server package nor any future host needs Workers' global types. The room is Cloudflare-only in this release (the self-host returns 503 on the WS and zero live counts in the overview), avoiding a large, risky Node port of hibernatable-WebSocket DOs; a full Node room is explicitly v2.1. Rate limiting is an in-process token bucket on the abuse surfaces (device flow, token mint, Slack OAuth callback), keyed on an IP the host vouches for (never a client-sent header); cross-node sharing is v2.2. SSO and hashed-metadata sync are v2.1 (no WorkOS account / no clean rotation design yet). ADR 0014.
- (D10) Policies and cost are built on one evaluator (`@lanekeeper/rules/policy`) and one parser (`daemon/usage.ts`), wired everywhere a decision or a count is made (hook, Action, CLI, daemon) — never a parallel implementation. A policy `deny` is a hard rule that blocks even in warn mode (unlike a clash, which only blocks in block mode); invalid policy files fail closed (no rules enforced, loud error). Transcript ingestion is incremental via a per-session byte offset so `Stop` and `SessionEnd` are both idempotent. Pricing rates in `packages/rules/pricing.json` are placeholders; the dashboard and MCP tool side of §25 is deferred to v2. ADR 0013.
- (D9) Slack notifications are sent inline (from the room DO and the ci-report route, deduplicated by a `notifications` row) rather than through a Cloudflare Queue (PLAN.md §21), since the only producers are low-rate and idempotent; a queue stays a change behind `notify` for the v2 daily digest. Billing is a pure state machine behind a `BillingProvider` interface (Paddle adapter); the dashboard is a React/Vite SPA that watches the room read-only and reads everything else over REST. ADR 0012.
- (D8) Cloud storage goes through a 4-method Db interface (D1 adapter now, SQLite for self-host) instead of Drizzle; plain SQL migrations. Team sync is one engine everywhere: daemons run the rules over local + remote change sets. ADR 0011.
- (D7) Website deviates from two DESIGN.md token uses for WCAG AA: code comments #A3A39E (graphite is 2.6:1 on asphalt) and light-theme warn #B67703 (signal-amber is 2.5:1 on concrete). ADR 0010.
- (D6) The Action reports R10 only when a pair fails together and both pass alone (stricter than PLAN.md's "this PR alone"), never builds fork heads, and strips tokens from build/test commands. ADR 0009.
- (D5) Agents without Claude Code hooks use MCP + instruction files; Cursor also gets hooks (`--agent cursor`), with explicit allow on preToolUse because Cursor treats a non-JSON reply as a block. Daemon IPC results are typed (`IpcResultOf`). ADR 0008.
- (D4) Hooks: warn mode attaches clash context to the tool call; Claude sees it with the tool result (verified in a real session), so "warned before the broken call is written" holds only in block mode (deny + reason). Recommend `mode: block` for teams that want prevention, `warn` for awareness. Each clash reaches a session once (PreToolUse, PostToolUse, prompt). ADR 0007.

- (D0) TypeScript 5.9.3 (plan pins 5.x); workspace packages export TS source, Node ≥ 23.6 runs it directly. ADR 0001.

- (D3) Daemon: lock-file single instance, private socket dir fallback, checkEdit compares before/after on one snapshot (no queue wait). ADR 0006.
- (D2) Change model diffs base vs a worktree snapshot commit; references are diffed lane-wide by target; R7 timestamp/table interleaving lowered to warn 0.7 for precision. ADR 0005.

- (D1) Local SQLite on Node uses the built-in `node:sqlite` module instead of `better-sqlite3` (no native
  builds; Node 26 has no better-sqlite3 prebuilds guaranteed). Minimum Node raised from 20 to 22.13
  (first release with `node:sqlite` unflagged). `bun:sqlite` stays the adapter for compiled binaries.
  See `docs/decisions/0002-sqlite-driver.md`.

## Open questions

- Latency budgets in CI (decided 2026-11-30, ADR 0028): the hook p95 (100 ms) and projection (50 ms) budgets are
  enforced on Linux CI and developer machines and reported as warnings on GitHub's shared macOS and Windows runners,
  whose Node start-up alone varies by tens of ms between runs. The e2e "fails open when the daemon is killed, then
  recovers" was a real bug, fixed in #151: a hook that gave up before the slow restarted daemon answered still used
  up the clash warning, so the session never heard it. The CLI "stops and restarts the daemon" failed
  once in the last 80 failed runs (Windows): the harness's 60 s limit killed `lk status` while the fresh daemon
  indexed, before the CLI's own 120 s budget for daemon calls. #154 gives that call the CLI's budget and, should it
  fail again, prints how long it took and the daemon log. macOS jobs cancelled at exactly 15 minutes with no log are
  GitHub runner capacity ("not acquired by Runner … after multiple attempts"), not a test: re-run them. Since #155,
  CI runs on pushes to master only, so each PR runs the matrix once. On
  Windows, the MCP claim test's daemon once exited during start-up (code 2) and passed on a re-run. The protocol test
  "collapses a file with more hunks than the cap…" (231 and 418 ms against a 200 ms bound there) now checks that
  collapsing grows linearly (24,000 vs 3,000 hunks, ratio under 24; 9.4–10.7 measured, quadratic would be ~64).

- Team sync's plan (ADR 0025): a hostile member can still make each room message cost ~100 ms within the caps,
  over the free plan's 10 ms CPU, and ordinary traffic at the rate limits can use up the free plan's account-wide
  D1/DO daily write quotas. Launch team sync on Workers Paid, or measure in workerd and add per-org quotas first.
  An owner "reset room" action needs an API route. The per-member shares (50 lanes, 25 claims, 2.5 MB) are a
  choice: four members at their share still fill a room's 200 lanes.

## Unverified in this environment

- ADR 0025 room limits: measured in Node, not workerd. The DO memory limit, its CPU limits, the WebSocket limit for
  sent messages and whether D1 calls from a DO count toward the 50-subrequest limit were not tested.

- M14: nothing was published (no npm account, GHCR push, GitHub Release, tap or Action repository) and neither workflow has run on GitHub. The release signature in the dry run uses an ephemeral key; keyless Sigstore signing happens only in CI. The darwin-x64 and windows-x64 binaries were compiled but never run (no Rosetta, no Windows here). linux-x64 doesn't run under Docker's qemu emulation on this arm64 Mac: the default build aborts and the baseline build hangs. The release workflow's native smoke jobs are their first real run. Binaries are 114–140 MB. Advisory GHSA-px8p-9vwx-vf98 (fflate, build-time only via satori) is now overridden to the fixed 0.7.5.

- Hook latency on Windows: on the GitHub Windows runner a bare `node -e 0` takes several hundred ms and the hook's
  pre-edit p95 was 624 ms (macOS 53 ms, Ubuntu 49 ms), so `check (windows-latest)` fails the 100 ms gate. The
  budget is verified on macOS and Linux only; a real Windows machine hasn't been measured.
- The dashboard's and the API's new headers, the edge rate limiter, `security.txt` and the zone settings in
  SETUP.md have not run on Cloudflare (no account). The CSP was checked in Chrome against a local static server.
- Windows daemon pipe (security review LOCAL-3, 2026-11-28): the pipe name now mixes in a random per-user key
  (`~/.lanekeeper/pipe.key`, in the user's profile) and clients ignore the endpoint record in `.git`, so another
  user can't guess the name and squat it. Only the name derivation is tested (as platform "win32" on macOS); no
  Windows machine ran it. Still not done: the pipe keeps libuv's default DACL and the client doesn't check the
  server process's owner SID (needs a native helper).

- Synthetic bench scenarios were written by agents that could run the tool; their perfect score is weaker evidence than it looks. Realistic upstream-derived scenarios are the less biased check.
- Realistic scenarios are not a blind holdout either. The first 21 (Python) initially scored high P 0.83 / R 0.63; the engine was then fixed for what they exposed: Python packages below the repo root, re-exported moves, and constructor keyword breaks. Of the 12 TS/JS ones, 8 passed on first run. Then CommonJS `require('./m').name` was added and one authoring error was corrected (zod-typescript-bump omitted the R4 conflict both same-line edits cause). Expectations were otherwise not changed to fit results.
- Hashed sync: tested in workerd (two machines with one key see R2 in plain names while the room holds only hashes; a pending first call is warned; a machine on another key stays online, apart, and both sides report it), in the CLI test (`lk sync key` → online, hashed) and in room unit tests (key groups, change set dropped on a key switch, route scoping, route wildcards, private members). A second review of the fixes found 7 more, all fixed: an old branch could switch a clone back to plain names (hashing is now sticky per clone until `lk sync plain`); claims kept plain text after a switch; an unreadable key could crash the daemon in the 30 s check; stopping sync left other machines' state behind; claim arbitration crossed key groups; a lane without a change set lost its claims in R5; and a `setRemote`/`checkEdit` cache race. An independent review found 11 issues in the first version (one machine could lock out the team; parameter names, versions, base refs and env value hashes went out plain; false high R2 from hashed keywords; and others), all fixed. The dashboard, Slack and history views weren't reviewed with hashed data.
- M13: SSO was tested only against mocks (an OpenID Connect IdP with real RSA/EC signatures, WorkOS, SCIM requests shaped like Okta's and Entra's, a DoH resolver), never real Okta, Entra, Google, Keycloak or WorkOS accounts. Hashed-metadata mode (`sync.hashedSymbols: true`) still fails closed. The self-hosted server runs on a single node (rooms and rate limits live in the process). Rate limiting is in-memory, so a multi-node deployment shares no limits (v2.2). Security reviews ran as agents or directly over the diff (the `security-review` skill can't run here — no origin remote).
- M12: pricing rates in `packages/rules/pricing.json` are placeholders, not verified against Anthropic's current published prices; the operator-override path from PLAN.md §25 is a follow-up. No real Claude Code session has driven the `stop` hook's usage ingestion end to end (only the M6 recorded transcript's shape informed the parser). Audit cloud chain + R2 export + retention from PLAN.md §24 are v2.
- M11: nothing deployed. No real Paddle account (prices, webhook secret, approved payment link are human steps — SETUP.md); Paddle and Slack tested only against local mock servers, not their real APIs; `SECRETS_KEY` not set in any real environment; the dashboard not deployed to Cloudflare Pages. The dashboard flow test drives the production React build in headless Chromium against the Worker in workerd. Security review ran as an agent (the skill needs an origin remote).
- M10: nothing deployed to Cloudflare; GitHub OAuth not exercised against real GitHub; tested only in local workerd via wrangler's test harness. The `security-review` skill can't run in this repository (it needs an origin remote); an equivalent security review ran as an agent.
- M9: not deployed (Cloudflare Pages + domain are human steps); no demo video yet; privacy policy and terms are drafts pending legal review; Team/Enterprise docs describe planned features, labeled "in development".
- M8: the Action has never run on GitHub-hosted runners or against the real REST API (fixture + fake API only); the dogfood workflow has not run.
- Cursor: no real Cursor session was run (not installed). The Write tool's `tool_input` names and the effect of an explicit `{"permission":"allow"}` are assumptions (ADR 0008).
- Team sync: two machines making the identical edit to the same lines (e.g. both running `lk sync on`, which writes the same `config.yml` line) get an R4 warn. Across machines there is no merge-tree, only hunk overlap; telling identical edits apart would need a content hash in the sync protocol, which isn't sent by design.
- Recorded bench misses: committed `.env` is deliberately not an env source (value hashes of real secrets would sync); R6 can't tell an added optional field from a breaking shape change (hono headers-neg FP); a class whose constructor break is reported as R2 doesn't also get R6 (typer).
- Plugin install was verified with `claude plugin marketplace add/install` under a temporary CLAUDE_CONFIG_DIR, not in the user's own Claude Code configuration (deliberately not modified).

- M0: the 3-OS CI matrix has not run — pushing is not authorized in this build. Local macOS arm64 only.

## Follow-ups

- Fixed in M4: intermittent snapshot misses (git racy-clean protection lost on the copied index) — see ADR 0003. Regression test forces second-granularity stat checks.

- Parser cleanup (simplify findings left for later, behaviour-neutral): share one `makeSymbol`, one cursor walk with enclosing/shadow stacks, and one `refFrom` helper across typescript.ts / python.ts / tags.ts.
- Tier 2: no arity for callables; Ruby paren-less calls not detected; Kotlin one-line nested classes lost; overload additions in Java/C# show as signature changes (capped at warn).

- Action (M8 simplify, skipped): memoize merge-tree per pair across pull requests on push events; needs a check that swapped sides report the same conflicted paths.
- M13, deferred: mapping IdP groups to roles; plan-gating SSO (PLAN.md lists it under Enterprise); the `users.github_id` NOT NULL schema debt; a cross-node rate limiter (v2.2). (SAML via WorkOS, SCIM, domain verification and role changes shipped; ADR 0018. Hashed-metadata sync shipped; ADR 0019.)
- Hashed sync, not done: the dashboard decoding hashes in the browser (needs a name dictionary only a checkout has); arbitrating claims on globs with a wildcard inside a segment (they stay local in hashed mode).
- M12, deferred to v2: OTLP receiver in the daemon.
- M10 security, deferred: tokens in the OS keychain; per-org salt for repo keys. (Rate limiting landed in M13.)
- M10 simplify, skipped (minor): memoize synced change sets in publish(), fetch the user in parallel on room connect, a shared refuse() helper in room.ts, shared test setup in apps/cloud/test.
- Turbo `typecheck` now depends on upstream typechecks (a cached bench typecheck hid an engine API change).
- Claims aren't tied to agent sessions yet (CLI and MCP send no session id), so session renewal/release never applies; docs now say claims last for their TTL.
- `languages` config field is reserved (not read); described as such.

- `catFileBatch` could fold into `runGit` once `runGit` supports stdin input and Buffer output (simplify finding, deferred).

- M10: define `Synced*` schemas as the base shape and have local schemas extend them, so sync is `Synced*.parse()` (zod drops local-only keys) instead of field-by-field stripping.

## Definition of done (PLAN.md §35), checked at M14

| Item | Status | Evidence |
| --- | --- | --- |
| `npx lanekeeper init`, 3 worktrees, 2 Claude Code sessions, the `login()` break: Claude warned before the broken call | met in block mode; warn mode warns with the tool result | M6 hook replay E2E plus real headless sessions. Block mode denies the write before it happens and Claude adapts; warn mode delivers the clash with the tool result, after the write (D4). The docs say so. |
| The Action on two conflicting PRs: ❌ with merge order, ✅ after a rebase | met on fixtures | M8 end-to-end tests (fixture origin + fake GitHub API); never run on GitHub |
| Two machines in team mode see each other live in the dashboard | met locally | M10 gate (two simulated machines, < 2 s) and the M11 Chromium flow (live lanes + R2 in the dashboard) in workerd; nothing deployed |
| Policies deny protected paths; audit log verifies; cost report per agent | met | M12 tests (deny through the hook in warn mode, `lk audit verify`, `lk usage --by agent`); pricing rates are placeholders |
| Self-hosted server works with docker-compose | met | `node scripts/selfhost-e2e.ts`: docker compose, two machines `lk login` (device flow) + `lk sync on`, each `lk status` shows the other's lane and the R2 clash through the self-hosted room, dashboard overview shows live counts; `apps/server/test/sync.test.ts` (clash < 2 s, claim arbitration, offline replay, room kept across a restart) |
| Bench, performance, Lighthouse ≥ 95, axe clean, security findings resolved | met | 187 scenarios, gates passed; `pnpm perf` all budgets met (10k files: index 6.3 s, lane recompute 62 ms, checkEdit p95 4.5 ms, 194 MB); Lighthouse 100 on 5 pages mobile + desktop; axe clean on 26 pages in both themes plus every dashboard page; security reviews in M10 (15), M13 (5 + 8) all fixed |
| Docs cover every command, config key, rule, integration; SETUP.md complete | met | CLI and config references generated from the command registry and the zod schema; rules page; agent, Action, team, policy, audit, cost, SSO, self-host pages; SETUP.md covers every PLAN.md §34 item (WorkOS replaced by direct OIDC, D12) plus releases |
