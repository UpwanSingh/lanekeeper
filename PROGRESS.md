# Lanekeeper — build progress

Running log for the build. Read this first every session. Plan: `docs/plan/PLAN.md`. Design: `docs/plan/DESIGN.md`.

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
| M13 | SSO, self-host, hardening (v2)    | todo        |          |
| M14 | Release & launch readiness        | todo        |          |

## Environment (build machine)

- macOS 26.7 arm64, Node 26.12.1, pnpm 12.23 (installed globally via npm; no corepack in Node 26), git 2.56.
- Docker CLI present; daemon not running at start of build.
- No bun, wrangler, cosign or act installed globally at start.

## Decisions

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

- None blocking yet.

## Unverified in this environment

- Synthetic bench scenarios were written by agents that could run the tool; their perfect score is weaker evidence than it looks. Realistic upstream-derived scenarios are the less biased check.
- Realistic scenarios are not a blind holdout either. The first 21 (Python) initially scored high P 0.83 / R 0.63; the engine was then fixed for what they exposed: Python packages below the repo root, re-exported moves, and constructor keyword breaks. Of the 12 TS/JS ones, 8 passed on first run. Then CommonJS `require('./m').name` was added and one authoring error was corrected (zod-typescript-bump omitted the R4 conflict both same-line edits cause). Expectations were otherwise not changed to fit results.
- M12: pricing rates in `packages/rules/pricing.json` are placeholders, not verified against Anthropic's current published prices; the operator-override path from PLAN.md §25 is a follow-up. No real Claude Code session has driven the `stop` hook's usage ingestion end to end (only the M6 recorded transcript's shape informed the parser). Audit cloud chain + R2 export + retention from PLAN.md §24 are v2.
- M11: nothing deployed. No real Paddle account (prices, webhook secret, approved payment link are human steps — SETUP.md); Paddle and Slack tested only against local mock servers, not their real APIs; `SECRETS_KEY` not set in any real environment; the dashboard not deployed to Cloudflare Pages. The dashboard flow test drives the production React build in headless Chromium against the Worker in workerd. Security review ran as an agent (the skill needs an origin remote).
- M10: nothing deployed to Cloudflare; GitHub OAuth not exercised against real GitHub; tested only in local workerd via wrangler's test harness. The `security-review` skill can't run in this repository (it needs an origin remote); an equivalent security review ran as an agent.
- M9: not deployed (Cloudflare Pages + domain are human steps); no demo video yet; privacy policy and terms are drafts pending legal review; Team/Enterprise docs describe planned features, labeled "in development".
- Telemetry: `lk telemetry on|off` only stores the choice; nothing is collected or sent yet (docs say so). Sending belongs to M14 (§31).
- M8: the Action has never run on GitHub-hosted runners or against the real REST API (fixture + fake API only); the dogfood workflow has not run.
- Cursor: no real Cursor session was run (not installed). The Write tool's `tool_input` names and the effect of an explicit `{"permission":"allow"}` are assumptions (ADR 0008).
- Recorded bench misses: committed `.env` is deliberately not an env source (value hashes of real secrets would sync); R6 can't tell an added optional field from a breaking shape change (hono headers-neg FP); a class whose constructor break is reported as R2 doesn't also get R6 (typer).
- Plugin install was verified with `claude plugin marketplace add/install` under a temporary CLAUDE_CONFIG_DIR, not in the user's own Claude Code configuration (deliberately not modified).

- M0: the 3-OS CI matrix has not run — pushing is not authorized in this build. Local macOS arm64 only.

## Follow-ups

- Fixed in M4: intermittent snapshot misses (git racy-clean protection lost on the copied index) — see ADR 0003. Regression test forces second-granularity stat checks.

- Parser cleanup (simplify findings left for later, behaviour-neutral): share one `makeSymbol`, one cursor walk with enclosing/shadow stacks, and one `refFrom` helper across typescript.ts / python.ts / tags.ts.
- Tier 2: no arity for callables; Ruby paren-less calls not detected; Kotlin one-line nested classes lost; overload additions in Java/C# show as signature changes (capped at warn).

- Codex hook adapter (M7 follow-up): Codex documents PreToolUse/PostToolUse hooks; needs the generated payload schema and an `apply_patch` parser. ADR 0008.
- Action (M8 simplify, skipped): memoize merge-tree per pair across pull requests on push events; needs a check that swapped sides report the same conflicted paths.
- M12, deferred to v2: operator-overridable pricing in `.lanekeeper/config.yml` (today `DEFAULT_PRICING` is the only source); OTLP receiver in the daemon and an MCP `lanekeeper_report_usage` tool; budget alerts (per org/repo/month) through the Slack `notify` path; cloud audit chain in D1 + daily R2 JSONL + retention settings; `lk audit verify`/export in the dashboard.
- M10 security, deferred: rate limiting on device-flow and API routes (M13 hardening); tokens in the OS keychain; per-org salt for repo keys.
- M11 review, deferred (low): the room checks the Team plan only at WebSocket upgrade, not on the live socket's 60 s re-check (`room-do.ts` `stillAllowed`), so a connection opened during the trial keeps syncing until it drops after the plan lapses. Add a plan check to the tick (costs a D1 read per socket per minute) in M13 hardening.
- M10 simplify, skipped (minor): memoize synced change sets in publish(), fetch the user in parallel on room connect, a shared refuse() helper in room.ts, shared test setup in apps/cloud/test.
- Turbo `typecheck` now depends on upstream typechecks (a cached bench typecheck hid an engine API change).
- Claims aren't tied to agent sessions yet (CLI and MCP send no session id), so session renewal/release never applies; docs now say claims last for their TTL.
- `languages` config field is reserved (not read); described as such.
- R6 precision: mark additive shape changes (new optional fields only) so they don't warn (hono-httpexception-headers-neg).

- `catFileBatch` could fold into `runGit` once `runGit` supports stdin input and Buffer output (simplify finding, deferred).

- M10: define `Synced*` schemas as the base shape and have local schemas extend them, so sync is `Synced*.parse()` (zod drops local-only keys) instead of field-by-field stripping.
