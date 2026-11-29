# 0013 — Policies, audit, cost

- Status: accepted
- Date: 2026-11-26
- Milestone: M12

## Context

PLAN.md §23–25. Docs read 2026-11-26:

- **Claude Code transcripts** (docs.claude.com/en/docs/claude-code/hooks): assistant turns are JSONL lines with
  `type: "assistant"` and a `message` object that carries `model` and a `usage` block
  (`input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, plus
  `cache_creation.*`/`service_tier`/`inference_geo`). Hooks receive `transcript_path`. The format is documented as
  evolving: parsers "should be flexible". Our own recorded M6 sessions confirmed the shape today.
- **Pricing**: Anthropic publishes prices as USD per million tokens, per model, with separate cache-read and
  cache-write ("ephemeral") rates. Values move; the published numbers are placeholders here.
- **Policies**: no external protocol — the format is ours (see §23).

Versions touched: zod 4.6.7 (pulled into `@lanekeeper/rules` for the policy schema), store schema bumped v1→v2.

## Contract (as documented)

- Hooks: `Stop` fires at the end of every assistant turn; `SessionEnd` fires when a session ends; both receive
  `transcript_path`. Agents may invoke either or both, so usage ingestion must be idempotent across both.
- Transcript: assistant lines may carry duplicate `message.id` across a resumed session; sum once per id.
- Pricing: USD per million tokens per model; distinguish input / output / cache read / cache write; a dated
  model id (`claude-haiku-5-5-20260101`) carries the undated id's rate.

## Decision

- **Policy evaluator** `@lanekeeper/rules/policy` (pure TypeScript, zod):
  - `.lanekeeper/policy.yml` (PLAN.md §23): rules have `id`, optional `match` (paths and/or symbol globs), optional
    `agents.kinds`, and one or more of `effect` (deny/warn), `require.claim` (soft/exclusive), `limit.concurrentLanes`,
    `ci.requireCombinedCheck`. An all-optional rule is rejected.
  - `evaluateEdit(policy, ctx)` returns `PolicyDecision[]` in rule order. `require` denies when no held claim
    covers the file at the needed mode (soft < exclusive); a symbol claim in the same file satisfies a
    path requirement. `limit` warns (or denies, when explicit) when more lanes touch the matched area than
    allowed, counting the editing lane. A rule's explicit `effect` overrides any default.
  - Fails closed: an invalid policy enforces nothing and returns an error to display.
- **Wiring, one evaluator everywhere** (PLAN.md §2 "one engine everywhere"):
  - Daemon `checkEdit` loads the policy once at engine open, evaluates it per edit, and folds a policy
    `deny` into the result's `Decision` as a hard block — unlike a clash, a policy deny blocks even in warn
    mode. The audit event records which rules fired.
  - Hook `pre-tool-use` surfaces policy denies as a block reason (alongside any clash reason) and policy
    warnings as a context message under the clash context.
  - CLI `lk policy test [file]` prints the loaded rules and errors; with a file, shows what an edit to it
    would trigger now. Supports `--agent <kind>` and `--json`.
  - GitHub Action: `ci.requireCombinedCheck` fails the job early with `::error::` naming the rule when no
    `build-command` or `test-command` is configured (push events don't run the combined check, so the guard
    runs only on pull_request).
- **Audit log** (PLAN.md §24): the hash-chained `events` table already exists from M4 (SHA-256 over the
  canonical JSON of the previous hash + event). New commands:
  - `lk audit verify [--json]`: recomputes the chain locally; exit 1 at the first broken link.
  - `lk audit export [--format jsonl|csv] [--after <seq>]`: streams the events to stdout for SIEM/archive.
  - A cloud chain and R2 daily objects are **not built yet** (v2 deliverable in §24); deferred to M13/M14.
- **Agent cost tracking** (PLAN.md §25):
  - `packages/rules/pricing.json` + `src/pricing.ts`: rates in USD per million tokens, per model, with an
    exact-then-prefix lookup so dated model ids match; `costOf()` is pure; null for an unknown model.
    Values are **placeholders**; operators override in config (not yet wired — v2 follow-up).
  - `packages/daemon/src/usage.ts` `parseUsageChunk`: defensive JSONL parser over an incremental chunk.
    Returns `{usage per model, consumed bytes up to the last complete line}`. Skips non-JSON / malformed
    lines; dedupes repeated `message.id` within the chunk; never throws on garbage.
  - Store v2 adds `transcript_cursor(session_id, path, offset)` so repeated Stop/SessionEnd hooks never
    double-count. Engine `ingestUsage` reads from the offset, parses, writes the per-model usage with
    estimated cost, advances the offset. File missing / shorter than offset: silent.
  - Hooks: `stop` ingests usage (turn-by-turn); `sessionEnd` ingests again to catch the final bytes (both
    idempotent through the cursor).
  - CLI `lk usage [--by model|agent|lane|day|session] [--json]` groups the usage table through an in-memory
    reduction; shows totals and labels them "estimated". No stub left.

## Deviations from PLAN.md

- **No OTLP receiver in the daemon** (§25 "optional"): kept out of M12 so there is no second usage path to keep
  in sync; add later behind the same `addUsage`/`usageReport` store calls.
- **No MCP `lanekeeper_report_usage` tool yet** (§25): the MCP server stays unchanged; adding it when another
  agent asks for it is a one-method change.
- **Pricing not user-overridable yet** (§25 "user-overridable in config"): `DEFAULT_PRICING` is the single source
  today; the override lives in the follow-ups.
- **Audit storage stays local** (§24 cloud chain + R2 + retention): the local chain and `verify` are v1; the
  cloud side is v2 and not needed by any current client.
- **No budgets / Slack alerts for cost** (§25): no org producer exists yet; wired behind `notify` later.

## Security

- Policy decisions appear in the audit event for the edit, with the rule ids that fired. A policy file that
  fails to parse is loudly reported and enforces nothing (fail open was deliberate and documented so a typo
  never silently breaks all editing).
- The transcript parser is bytes-in → counts-out, never reading or forwarding transcript content; no code
  leaves the machine. Per-session byte offsets are local-only.
- The Action's CI guard only reads the repo's `.lanekeeper/policy.yml` (its own checkout), no network.

## Consequences

- Verified: 11 policy evaluator tests; policy-deny-through-the-hook (warn mode, with the message) and an
  allowed edit; Action CI guard (fails without a build/test command, passes with one); real `lk audit verify`
  and `lk audit export` on a 3-worktree repo; transcript parser unit tests (sums, byte-offset, id dedupe,
  garbage); incremental `ingestUsage` + `usageReport` on a real file with append-only growth. 511 unit
  + 8 e2e + 187 bench scenarios green.
- **Unverified (human / external)**: pricing rates — placeholders only; `.lanekeeper/policy.yml` has no
  dashboard editor yet (§23, M11 marked "v2"); no real session has driven the `stop` hook's usage ingestion
  (the recorded M6 transcript matches the parser's shape but is not replayed end-to-end).
- Not done (v2): cloud audit chain + R2 export + retention; user-overridable pricing; OTLP receiver and MCP
  report-usage; budget alerts via Slack.

## Update (M14): cost across tools and the team

- `cost.pricing` in `.lanekeeper/config.yml` lays per-model rates over `pricing.json` (`withOverrides`);
  `cost.acceptReportedUsage` opts a repository in to MCP `lanekeeper_report_usage`; `lk usage import` reads a
  transcript or JSONL lines in the MCP tool's shape.
- With team sync on, the daemon uploads daily totals per (day, model, agent) for this month and last to
  `POST /v1/repos/:id/usage` after usage is recorded and on start (debounced; retried after a failure). The server
  keys rows by (repo, user, machine, day, model, agent), so an upload replaces the same user's earlier numbers and
  can't touch anyone else's (migration 0005). Only token counts and the client's cost estimate are sent.
- `GET /v1/orgs/:org/usage?month&by=repo|model|agent|day|user` rolls them up (by developer: owners and admins
  only); `PUT /v1/orgs/:org/budgets` sets org-wide or per-repository monthly budgets. After an upload, a budget's
  first pass over 80% and over 100% in a month posts to Slack (`notify` kind `budgets`, deduplicated per
  budget, month and level; a jump straight past 100% sends one alert). The dashboard's Usage and cost page shows
  both. Tested in workerd (`apps/cloud/test/usage.test.ts`), through the self-host with a real sync client, and in
  the dashboard flow (axe in both themes).

## Update (M14): the organization's audit log

- `apps/cloud/src/audit.ts`, migration 0006: a chain per org in D1 (`audit_events`: seq, at, type, actor, data,
  prev_hash, hash = sha256(prev_hash + canonical_json({seq, at, type, actor, data})), with the same pure-TS SHA-256
  and canonical JSON as the local log). Appends race safely: two writers that pick the same seq collide on the
  primary key and the loser retries on the new head. Recording never fails the action (logged instead).
- Recorded: member invite/join/remove, org-scoped token create/revoke, repo link (first time only), Slack
  connect/update/disconnect, SSO update/remove (no secret), budgets, Paddle billing changes, CI verdicts, audit
  retention, and the room's clash open/ack/resolve (only clashes the room newly opened, not re-sent ones).
- Owners and admins: `GET /v1/orgs/:org/audit` (`after`, `limit`, `type`), `/audit/verify` (walks from the anchor;
  reports the first missing, unlinked or edited event), `/audit/export?format=jsonl|csv` (SIEM field names).
  Owners: `PUT /audit/settings {retentionDays: 30..3650}`; default 90 days, 365 on Enterprise.
- Daily (Worker cron; the self-host's timer): each finished day goes to `AUDIT_ARCHIVE` as
  `audit/<org>/<day>.jsonl` (R2; on the self-host a directory beside the database), then events past retention are
  deleted and `audit_state` keeps the last deleted event's seq and hash as the anchor, so the rest still verifies.
- Dashboard: the Audit log page (events, the verification line, export, retention).

## Update (M14): organization policy and CODEOWNERS

- `mergePolicies(org, repo)` (rules, pure): org rules first; a repo rule with an org rule's id is dropped, so a
  repository can't weaken it; the repo's `owners` setting stays. One evaluator everywhere still holds.
- Cloud (migration 0007): `GET /v1/orgs/:org/policy` (members, and sync tokens), `PUT` (owners/admins; validated with
  the daemon's parser, the error returned), `DELETE`, `POST /policy/test` (a draft or the saved policy against a path
  and agent kind; no claims or other lanes on the server). Saves and removals are audited.
- Delivery: the daemon's sync client pulls the policy on start and every 10 minutes and hands it to the engine,
  which stores the YAML in its meta table (enforced offline and across restarts). Deviation from PLAN.md §23's
  `policy_update` push: a pull works the same on both hosts without a room change, and a policy edit reaching
  machines within 10 minutes is enough for rules people edit by hand. An invalid org policy enforces none of its
  rules and is reported (`lk policy test`, the daemon log), as a broken `policy.yml` is.
- The GitHub Action, with a `cloud-token`, fetches the org policy of the repository's org and merges it before the
  `ci.requireCombinedCheck` guard.
- CODEOWNERS (`owners: { from: CODEOWNERS }`): `parseCodeowners`/`ownersFor` (rules, pure; GitHub's matching, last
  line wins, `dir/*` only direct children), read from `.github/`, the root or `docs/`; clash suggestions gain
  "Owners: …".
- The rules package is back at 100% statements, branches, functions and lines (the M12 policy code had gaps).

