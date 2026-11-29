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
- **One room on both hosts** (updated in M14; first shipped as a 503 stub). The Durable Object's logic moved to
  `apps/cloud/src/room-core.ts` behind a small host interface (SQL with transactions, sockets with attachments,
  an alarm); `room-do.ts` adapts it to hibernatable WebSockets, DO SQLite and alarms, and `apps/server/src/room.ts`
  to `ws` WebSockets, one SQLite file per room under `rooms/` beside the database, and a timer. The server's
  `upgrade` handler runs the same Hono route (requireAuth, membership, plan, Origin) with a per-request room
  namespace that captures the accepted identity, then completes the handshake; a refusal goes back as the route's
  HTTP response. Messages are handled one at a time per room, as the DO's input gate does.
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

### SSO (PLAN.md §26) — see ADR 0015

Deferred when this ADR was first written, then built later in the same milestone as generic per-org OpenID
Connect, tested against a mock IdP (ADR 0015). SAML, WorkOS, SCIM and domain verification stay deferred to v2.1.

### Hashed-metadata mode (PLAN.md §29) — still fail-closed (built later: ADR 0019)

M10 recorded that `sync.hashedSymbols: true` would make the daemon refuse to start team sync rather than
send plain names. That guard remains. A real implementation hashes every identifier on the way out
(labels, paths, symbol ids, references, claim targets); it also needs a per-org key and clear rotation rules.
Deferred to v2.1 with SAML.

## Deviations

- ~~No Node room~~: resolved in M14 (see "One room on both hosts"); PLAN.md §27's single-node in-process room.
- **No SAML, no hashed mode**: see above (OIDC SSO is ADR 0015).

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
configured `API_URL`, so a TLS-proxied self-host gets Secure cookies; a refused room upgrade gets the route's own status and body.

Since M14 the bucket key (`clientKey`, renamed from `clientIp`) folds IPv6 addresses to their /64 prefix and
IPv4-mapped IPv6 to IPv4, and live room sockets are closed (4002) when the org's Team plan lapses, at the same 60 s
re-check that catches revoked tokens. Follow-up: cross-node limiter state (v2.2).

## Consequences

- Verified: full HTTP API against an ephemeral SQLite DB (dev-login → create org → mint token → link repo →
  billing status → overview with zero live counts); room WS politely refused with 503; rate-limiter unit
  tests + a /auth/device/start test that returns 429 with `Retry-After` after a burst. 521 unit + 8 e2e +
  187 bench green.
- **Unverified / deferred:** SAML SSO (OIDC SSO is ADR 0015) — v2.1; hashed-metadata sync — v2.1; cross-node
  rate limiter — v2.2. (The Node room shipped in M14: `apps/server/test/sync.test.ts` and
  `scripts/selfhost-e2e.ts`.)
- SETUP.md gains a "Self-hosted server" section with the start command, the required env vars, and
  `TRUST_PROXY=1` for deployments behind a reverse proxy.
