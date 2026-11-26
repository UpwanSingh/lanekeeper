# 0014 — Self-hosted server and hardening

- Status: accepted
- Date: 2026-11-26
- Milestone: M13 (SSO, self-host, hardening — v2)

## Context

PLAN.md §27–30. Docs read 2026-11-26:

- **`@hono/node-server`** (2.1.11): the Node adapter for Hono. `serve({ fetch, port, hostname })` returns a
  `node:http.Server`; the second argument of `fetch` is the Hono env (`c.env`) and the third is
  `executionCtx`, so a Hono app written for Workers runs unchanged as long as the env shape matches.
- **node:sqlite** (`DatabaseSync`): synchronous, no native build, already used by `@lanekeeper/store` through
  `openDb` (ADR 0002). It does not support `D1Database`'s callback-based `prepare().bind()` API out of the box,
  so an adapter is needed.
- **WorkOS SSO**: SAML + OIDC behind the WorkOS SDK. No account was set up in this build, and a mock SAML IdP
  with full XML signing is substantial work.

Versions: `@hono/node-server` 2.1.11 (new workspace dep), everything else unchanged.

## Decision

### Self-hosted server (`apps/server`)

- **Reuse the exact cloud routes** by importing the Hono `app` from `@lanekeeper/cloud/app`. The cloud package's
  `AppEnv` was refactored to be self-contained (structural `Database` and `RoomNamespace` types, instead of
  the Workers-global `D1Database`/`DurableObjectNamespace`), so the app is now importable from any package.
- A **D1-shaped adapter over node:sqlite**: `apps/server/src/db.ts` presents the exact
  `prepare → bind → first/all/run` + `batch` surface the cloud's `d1()` helper expects, backed by
  `@lanekeeper/store/sqlite`'s synchronous driver. The adapter loads the cloud's `migrations/*.sql` so both
  hosts share one set of migrations.
- **Room stub** (`room-stub.ts`): the self-hosted server's `env.ROOM.getByName(id)` returns a handle whose
  `.fetch()` answers `503 { error: { code: "not_supported", message: … } }` and `.summary()` reports zero
  live counts. A full Node port of `RepoRoom` (hibernatable WebSockets, per-DO SQLite, alarms) is non-trivial
  and labelled **self-host v2.1**. Every other HTTP route — auth, orgs, members, invites, tokens, repos,
  billing, Slack, policies, CI — behaves identically on both hosts.
- `startServer({...})` is the test entry; `node src/main.ts` runs it from env variables (`API_URL`,
  `APP_URL`, `DATABASE_PATH`, optionally `GITHUB_CLIENT_*`, `PADDLE_*`, `SLACK_*`, `SECRETS_KEY`, `DEV_LOGIN`).
  The daily seat sync (M11) runs on a `setInterval`.

### Hardening (`apps/cloud/src/ratelimit.ts`)

- An in-memory **token bucket** (`tokenBucket(capacity, refillPerSec)`); a `rateLimit(limiter, keyFn)` Hono
  middleware returns `429` with a `Retry-After` header when a bucket is empty.
- Applied to the abuse surfaces: `POST /auth/device/start` (5 burst, 1 every 2 s per IP),
  `POST /auth/device/poll` (120 burst, 2/s per IP; per-device pacing is RFC 8628 `slow_down`),
  `POST /tokens` (10/min per user), `GET /slack/oauth/callback` (60 burst, 1/s per IP). The Paddle webhook
  is not IP-limited (see the security review).
- Cross-isolate / cross-node sharing is **not** addressed here (v2.2 follow-up); within one Worker isolate
  or one self-hosted Node process the bucket is consistent, and Cloudflare's own edge-level limits sit
  outside this.

### SSO (PLAN.md §26) — deferred to v2.1

WorkOS SAML/OIDC with a mock test IdP was in M13's gate. In this build:

- No WorkOS account exists to exercise their API or SDK against test mode.
- Writing a mock SAML IdP with full XML-dsig signatures (and keeping it faithful to a real one) is
  substantial code to maintain for no deployed consumer.
- OIDC can be exercised against a local mock implementing the discovery + authorization_code flow, but the
  dashboard SSO flow it would plug into is itself a v2 page (M11 shipped it as "in development").

Recorded as **M13 deferred, v2.1**. Nothing SSO-related exists yet — no routes, no dashboard page, no
config — so nothing in the current build could accept an unverified SSO assertion.

### Hashed-metadata mode (PLAN.md §29) — still fail-closed

M10 recorded that `sync.hashedSymbols: true` would make the daemon refuse to start team sync rather than
send plain names. That guard remains. A real implementation hashes every identifier on the way out
(labels, paths, symbol ids, references, claim targets); it also needs a per-org key and clear rotation rules.
Deferred to v2.1 with the SSO work.

## Deviations

- **No Node room**: the self-host refuses WS (503) and reports zero overview counts, versus PLAN.md §27 which
  said "@lanekeeper/room in-process … one room object per repo, single node". Documented in `SETUP.md` and in
  the test's assertion so it isn't silent.
- **No SSO, no hashed mode**: see above.

## Security review (M13)

The review agent was stopped by a usage limit before reporting, so the review was done directly over the M13
diff (the `security-review` skill still can't run here — no origin remote). Five findings, all fixed with
regression tests:

1. **High (self-host): the rate limiter was bypassable.** `clientIp` trusted `cf-connecting-ip` and
   `x-forwarded-for`; without Cloudflare in front both are client-written, so a fresh value per request got a
   fresh bucket. Now `clientIp` reads `c.env.CLIENT_IP` (set per request by the self-hosted server from the
   socket, or from its trusted proxy's last `x-forwarded-for` entry when `TRUST_PROXY=1`) and otherwise only
   `cf-connecting-ip`, which Cloudflare overwrites. Tests: spoofed headers don't buy new buckets; behind a
   proxy, clients are told apart by the proxy's entry.
2. **Medium: environment could replace bindings.** `startServer` spread `opts.env` after `DB`/`ROOM`/URLs and
   the CLI passed all of `process.env`, so a variable named `DB` would have replaced the database. Now only an
   allow-list of optional keys is copied, and the bindings are set last. Test: the shared test server runs with
   `DB`/`ROOM`/`API_URL` strings in its env.
3. **Medium: the Paddle webhook was IP-limited.** Every customer's events come from Paddle's few addresses, so
   60/min would have throttled Paddle itself; the signature check already rejects forgeries. Limiter removed.
4. **Medium: device polling was over-limited.** One poll per 5 s per IP refused a second person signing in
   behind the same NAT. Per-device pacing is RFC 8628 `slow_down` in `pollDevice`; the IP bucket (120 burst,
   2/s) now only stops hammering with guessed codes.
5. **Low: unbounded bucket map.** Cleanup ran only on a denied request, so many distinct keys (cheap with IPv6)
   grew memory forever in a long-lived process. New keys now trigger a sweep at 10,000, then oldest-first
   eviction. Test: 25,000 never-denied keys stay ≤ 10,000.

Checked and fine: parameters always go through `bind()` (no SQL string building in the adapter); dev login
stays off unless `DEV_LOGIN=1` and the configured `API_URL` is local; the `__Host-` cookie follows the
configured `API_URL`, so a TLS-proxied self-host gets Secure cookies; the room stub's 503 is returned as-is.

Follow-ups: key IPv6 callers by /64 (one host owns a whole prefix); cross-node limiter state (v2.2).

## Consequences

- Verified: full HTTP API against an ephemeral SQLite DB (dev-login → create org → mint token → link repo →
  billing status → overview with zero live counts); room WS politely refused with 503; rate-limiter unit
  tests + a /auth/device/start test that returns 429 with `Retry-After` after a burst. 521 unit + 8 e2e +
  187 bench green.
- **Unverified / deferred:** SSO (no WorkOS, no mock SAML IdP) — v2.1; hashed-metadata sync — v2.1; cross-node
  rate limiter — v2.2; Node self-host for the room — v2.1 (`SETUP.md` is explicit about this).
- SETUP.md gains a "Self-hosted server" section with the start command, the required env vars, and
  `TRUST_PROXY=1` for deployments behind a reverse proxy.
