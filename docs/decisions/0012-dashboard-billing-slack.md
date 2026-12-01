# 0012 — Dashboard, billing (Paddle) and Slack

- Status: accepted
- Date: 2026-11-25
- Milestone: M11

## Context

PLAN.md §20–22. Docs read 2026-11-25:

- **Paddle Billing** (developer.paddle.com): webhooks are signed `Paddle-Signature: ts=…;h1=…`, where `h1` is the
  hex HMAC-SHA256 of `${ts}:${rawBody}` under the notification secret; several `h1` appear during secret rotation;
  delivery is at-least-once and unordered, so handlers deduplicate by `event_id` and order by `occurred_at`; a 5-minute
  timestamp tolerance is recommended. Create a checkout with `POST /transactions` (returns `data.checkout.url` when a
  default payment link is approved); a self-serve portal with `POST /customers/{id}/portal-sessions`; update seats with
  `PATCH /subscriptions/{id}` (`proration_billing_mode`). Entities carry `custom_data`, which we use to stamp `org_id`.
- **Slack** (api.slack.com): OAuth v2 (`GET /oauth/v2/authorize` → `POST /oauth.v2.access`, HTTP Basic client
  credentials, `x-www-form-urlencoded`), scopes `chat:write` + `channels:read`; `conversations.list`,
  `chat.postMessage`; Web API methods answer HTTP 200 with `{ ok: false, error }` on failure. Block Kit for messages.
- **React 19.3 + Vite 8.3** for the dashboard SPA (`@vitejs/plugin-react` 6.3); a static build served by any static
  host (Cloudflare Pages), API URL baked in at build from `VITE_API_URL`.

Versions: React 19.3.1, react-dom 19.3.1, Vite 8.3.8, @vitejs/plugin-react 6.3.0, @types/react 19.3.2, zod 4.6.

## Contract (as documented)

- Paddle signature: split the header on `;`, read `ts` and every `h1`, recompute `HMAC-SHA256(secret, "${ts}:${raw}")`
  and compare in constant time against any `h1`; reject when `|now − ts| > 300 s`. The webhook body must be read as the
  raw text that was signed (not re-serialised).
- Slack OAuth: `oauth.v2.access` returns `{ ok, access_token, team: { id, name } }`; `ok: false` carries `error`.
- The dashboard computes a repository's key the same way the daemon does (`repoIdFromRemote` = SHA-256 of the
  normalized origin URL), so a repo linked from the browser and one linked by `lk sync on` are the same row.

## Decision

- **Dashboard (`apps/dashboard`)**: React SPA, hand-rolled history-API router (no router lib), `fetch`-based API client
  with zod-validated responses, OS-driven light/dark theme, tokens from `@lanekeeper/ui`. Live repo view (DESIGN.md §7)
  subscribes to the room as a read-only `watch`er and applies the same `applyDelta` the daemon uses; everything else is
  REST. Pages: sign in / device confirm / invite accept, org overview (live counts + 7-day sparkline), repo live view
  (lane-map SVG with claims and clash connectors, clash detail panel with acknowledge), merge plan (reuses
  `@lanekeeper/rules` `planMerge` + a layered DAG), PR checks, history (per-day severity bars, MTTR, top symbols),
  settings (members, invites, tokens, Slack, billing). v2 pages (policies, audit, usage) are shown, marked "in
  development". States for every view: loading skeletons, empty with the exact command, error with retry, an offline
  banner, and the reconnecting room state. Keyboard: `g o`, `g r`, `/`, `?`. Verified in Chromium (axe clean in light
  and dark on every page) by the M11 gate `apps/dashboard/test/flow.test.ts`.
- **Billing (`apps/cloud/src/billing`)**: a pure state machine (`state.ts`) separate from the Paddle adapter
  (`paddle.ts`), behind a `BillingProvider` interface (`createCheckout`, `portalUrl`, `reportSeats`) so a Stripe
  adapter could replace it. 14-day Team trial on org creation; `trialing → active → past_due → canceled`; a failed
  payment keeps Team for 7 days of grace, then degrades to Free (local tooling never breaks). `applyBillingEvent`
  ignores events older than the last applied one. Plan gating: team sync, Slack, and history beyond 7 days require an
  effective Team plan. Webhooks verified, deduplicated by `event_id` (`webhook_events`), and the named org must exist.
  Seats are the month's active developers; a daily cron (`seats.ts`) reports them to Paddle.
- **Slack (`apps/cloud/src/slack.ts`)**: per-org install via OAuth v2 with an HMAC-signed `state` (`org:user`); the bot
  token is stored AES-GCM-encrypted (`SECRETS_KEY`). `notify` is the one notification path: it looks up the install and
  channel, checks the per-kind setting, claims a dedupe key in `notifications` (INSERT OR IGNORE), then posts a Block
  Kit message. It **never throws** and returns a boolean. Alerts: a new **high** clash (from the room DO) and a PR whose
  CI verdict turned to `breaks` (from the `ci-report` route). Messages carry names, paths and links — never code.
  Amended for M16 (ADR 0032): the landing queue posts when a pull request lands, and when the queue itself takes one
  out (`failed_together`, `conflicts`, `rejected`; not when a person takes it out or closes it), behind the
  `landing` setting (default on). The text comes from the protocol's `LANDING_REMOVED_TEXT` and
  `landingFailureText`: the step, the exit code and the pull requests that landed before it in the run, never output. Dedupe key
  `land:<repoId>:<baseRef>:<pr>:<enqueuedAt>:<state>`, so a pull request that rejoins and lands again is announced again.
- **GitHub Action cloud report (`packages/action/src/cloud.ts`)**: when `cloud-token` (org-scoped, `ci` scope) is set,
  the Action resolves the repository id by matching `repoIdFromRemote(server/owner/repo)` against the token's orgs'
  repos, then `POST`s `{ prNumber, headSha, verdict, report }` to `/v1/repos/:id/ci-report`. The report is a summary
  plus the clashes (rule, severity, summary, the other PR numbers) — no code. Fails open: any problem is a workflow
  notice/warning, never a failed check. This replaces the M10 stub that logged "cloud-token is ignored".

## Deviations from PLAN.md

- **No notifications queue (PLAN.md §21 "via `notifications` queue").** Slack messages are sent inline from the request
  (`c.executionCtx.waitUntil`) and from the room Durable Object, deduplicated by a row in the `notifications` table,
  rather than through a Cloudflare Queue. Rationale: the only producers are the DO (one message per new high clash) and
  the `ci-report` route (one per verdict change to `breaks`), both already low-rate and idempotent via the dedupe key;
  a queue adds a binding, a consumer Worker and ordering concerns for no present benefit. The table-based dedupe makes
  adding a queue later (for grouping/rate-limiting a daily digest) a change behind `notify`, not a rewrite. Recorded as
  a follow-up for the daily-digest feature (v2).
- **No Drizzle / grouped digests yet** (as in 0011): queries go through the `Db` interface; the daily digest in §21 is
  v2.

## Security review (M11)

- Paddle webhooks are rejected unless a valid `h1` matches over the raw body within the 5-minute window; events for an
  unknown org are acknowledged (200) but ignored; replays are dropped by `event_id`. The checkout/portal/seat calls go
  only to the configured `PADDLE_API_URL` (no user-controlled host → no SSRF).
- Slack OAuth `state` is HMAC-signed and verified, carrying the org and user; the callback re-checks that the user is an
  owner/admin of that org before storing the token. `conversations.list`/`chat.postMessage` hit only `SLACK_API_URL`
  (default `https://slack.com/api`), never a user-supplied URL. The bot token is encrypted at rest; `notify` never logs
  it. Changing the channel/settings or disconnecting requires owner/admin; reading the Slack status requires membership.
- Org-scoped tokens still can't create orgs, mint/revoke tokens, or touch another org (`requireUnscoped`,
  `tokenAllowsOrg`); session mutations need CSRF. The dashboard only ever sends the identifiers above and reads
  names/paths/hashes; it opens the room with the session cookie and the dashboard `Origin`, as the room route requires.
- The Action's `cloud-token` is used only as a Bearer to the configured Lanekeeper API; a reporting failure can never
  fail a user's CI check.

## Consequences

- Verified: billing state machine (`billing.test.ts`), Paddle webhook/checkout against a mock Paddle
  (`billing-api.test.ts`), Slack install→channel→alert (high clash over the room, PR `breaks`) against a mock Slack
  (`slack.test.ts`), team routes (`team.test.ts`), the Action cloud reporter against a mock API (`action/test/cloud.ts`),
  and the end-to-end dashboard flow in Chromium with axe (`dashboard/test/flow.test.ts`).
- **Unverified (human steps, SETUP.md):** a real Paddle account, prices, webhook secret and approved default payment
  link; a real Slack app and its OAuth; `SECRETS_KEY` in production; the dashboard deployed to Cloudflare Pages; Paddle
  and Slack behaviour against their real APIs.
- Not done (v2): daily Slack digest and grouping, a notifications queue, policies/audit/usage dashboard pages.
