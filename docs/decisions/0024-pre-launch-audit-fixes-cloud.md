# 0024 — Pre-launch audit fixes: identity, sessions, billing binding, secrets, bounded jobs (cloud API)

- Status: accepted
- Date: 2026-11-28
- Milestone: follow-up to ADR 0021 (pre-launch security audit)

## Context

A pre-launch audit of the API (authorization, configuration, availability on the Workers Free plan) confirmed these
findings in `apps/cloud` and `apps/server`, most with a repro against the Worker in workerd:

- AUTHZ-1: an admin could repoint the org's SSO at an IdP they run and sign in as a SCIM-provisioned owner: the
  callback linked a new identity to any SCIM user with a matching email, whatever the issuer.
- AUTHZ-2: admins could remove owners (role changes already refused that). AUTHZ-3: `GET /orgs/:org/slack/install`
  accepted any token, including an org-scoped `ci` token, and the Slack callback checked only the user named in the
  state, not the caller. AUTHZ-4: a SCIM user whose login equals a GitHub login could accept that person's invite.
  AUTHZ-6: invites outlived the admin who sent them and couldn't be withdrawn.
- AUTHZ-5 / CONFIG-4: sessions slid forever and wrote to D1 on every request; tokens did too (`last_used_at`).
- CONFIG-1: a subscription that wasn't entirely Team prices was classified Enterprise (also when no price ids were
  configured), and `custom_data.org_id` was trusted as is. CONFIG-2: billing defaulted to Paddle's sandbox API.
  CONFIG-3: the edge limiter exempted any path ending in `/webhooks/paddle`. CONFIG-5: any non-empty
  `SECRETS_KEY` was accepted and one key encrypted secrets and signed both OAuth states. CONFIG-6: a self-host with
  `DEV_LOGIN=1` and `TRUST_PROXY=1` trusted `x-forwarded-for: 127.0.0.1` as a loopback caller.
- AV-7: one person could create any number of orgs, each with a fresh trial. AV-8: the daily job did every org in
  one invocation (beyond 50 subrequests), audit verify/export read the whole log per request, and clash history,
  CI reports and usage rows were never deleted.

Sources (retrieved 2026-11-28): Paddle webhook reference for `subscription.created`
(developer.paddle.com/webhooks/subscriptions/subscription-created: `data.transaction_id` is "the Paddle ID of the
completed or billed transaction that caused Paddle to create this subscription", present on that event only),
Paddle `POST /transactions` (response `data.id`, `data.checkout.url`); WebCrypto HKDF (`deriveKey` with
`{ name: "HKDF", hash, salt, info }`); Workers limits (50 subrequests per invocation on Free, cron triggers).

## Contract

- Paddle: `subscription.created` carries `data.transaction_id`; `transaction.*` events carry the transaction as
  `data.id` and `data.subscription_id`; `POST /transactions` returns the transaction id in `data.id`.
- `SECRETS_KEY`: at least 32 characters and at least 8 distinct characters. Subkeys: HKDF-SHA256, salt
  `lanekeeper`, info `lanekeeper <purpose> v1` with purposes `secrets` (AES-256-GCM), `slack-state` and `sso-state`
  (HMAC-SHA256).
- New migration `0011_audit_fixes.sql`: `scim_users.sso_issuer`, `orgs.created_by`, `billing_checkouts`,
  `audit_state.daily_done_on`.

## Decision

- **SCIM users are bound to an issuer.** At provisioning, `scim_users.sso_issuer` records the org's SSO issuer;
  if the org has no connection yet, its first connection adopts them (the binding is set when the first connection
  is saved). An SSO sign-in links to a provisioned person only when the connection's issuer equals that binding;
  otherwise it is refused (`sso_unbound`), and changing the issuer later rebinds nobody. This is simpler than
  re-checking every identity and safe even if whoever controls SSO is hostile. The cost: after a real IdP migration,
  people provisioned under the old IdP must be deprovisioned and provisioned again by the directory.
- **SSO, SCIM and verified domains are owner-only** (PUT/DELETE SSO, SCIM token create/rotate and disable, add,
  verify and remove domains). Admins still read the SSO status. Only owners remove owners (DELETE now matches
  PATCH); anyone may still leave.
- **Slack install** takes `requireAuth("admin")` + `requireUnscoped` like the other Slack writes, and the callback
  requires a browser session whose user is the one in the state and is an owner or admin of the org.
- **Invites**: accepting needs a GitHub account (positive `github_id`) with the invited login, and the inviter must
  still be an owner or admin. `DELETE /orgs/:org/invites/:id` (owners and admins, audited as
  `member.invite_revoke`) withdraws one; the dashboard lists pending invites with a Withdraw button.
- **Sessions** last 30 days from last use and at most 90 days from sign-in (the server decides; the cookie lives 90
  days); the expiry moves forward at most once
  a day. API and SCIM tokens record `last_used_at` at most hourly.
- **Billing fails closed.** A subscription is Team when every line is a configured Team price, Enterprise when
  every line is a Team or listed `PADDLE_PRICE_ENTERPRISE` price, and otherwise ignored with an error log. With no
  Team price configured the webhook answers 500 so Paddle retries. A subscription belongs to the org whose checkout
  (recorded in `billing_checkouts` when this server opens it) created it: `subscription.created` binds it through its
  `transaction_id`; events for a subscription bound to another org are ignored; other events for an unbound
  subscription answer 409 (Paddle retries, e.g. an update that overtook its `created`). `PADDLE_API_URL` has no
  default: without it billing is "not configured"; `wrangler.jsonc` sets the sandbox for staging and the live API
  for production.
- **Edge limiter** exempts exactly `POST /v1/webhooks/paddle`.
- **SECRETS_KEY**: a weak key counts as no key (Slack and SSO off, error logged once per isolate). Each purpose uses
  its own HKDF subkey, so a state signed for Slack doesn't verify as the SSO cookie. Nothing is deployed, so stored
  values under the old scheme need no migration.
- **Self-host** refuses to start with `DEV_LOGIN=1` and `TRUST_PROXY=1` together.
- **Orgs per person**: at most 5 owned orgs; a person's first org gets the 14-day Team trial, later ones start on
  Free (`orgs.created_by`).
- **Bounded work**: the daily job takes orgs not done today, least recently done first, and stops before 40
  queries/archive writes; an org whose archive is behind resumes where it stopped (`archived_through`), and skips
  days without events. The Worker runs it every 15 minutes (seat sync stays daily at 03:17); the self-host runs the
  batches back to back. Per org it also deletes clash history, CI reports and usage older than the plan keeps
  (Enterprise 365 days, otherwise 90, the Team plan's "90 days of history"). Audit verification checks 1,000 events
  per request and answers `next` to continue (the dashboard follows it); export holds at most 20,000 events per file
  and sets `X-Next-After` for the rest; the history endpoint counts symbols over at most 5,000 recent clashes. A
  repository keeps only the latest CI report per pull request, for its 100 most recent pull requests.

## Consequences

- Owners carry more of the identity setup; admins see the SSO status but can't change it. The dashboard hides the
  SSO form, Verified domains and Directory sync from admins.
- Re-verify the Paddle fields above if Paddle changes its webhook shape. A subscription created outside the
  dashboard's checkout (for example by hand in the Paddle dashboard for an Enterprise contract) is ignored; binding
  one by hand means inserting its transaction into `billing_checkouts` first.
- The daily job's throughput on Workers Free is roughly 5 orgs per run, ~480 orgs a day; beyond that, raise
  `DAILY_BUDGET` on the paid plan (1,000 queries per invocation) or move the work to a queue.
- Not done here: the audit's room findings (`room-core.ts`, `packages/room`, `packages/rules`, `packages/protocol`,
  `apps/server/src/room.ts`) belong to the room fixes; seat sync still loops over every subscription in one run.
