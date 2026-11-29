# 0011 — Cloud core and team sync

- Status: accepted
- Date: 2026-11-25
- Milestone: M10

## Context

PLAN.md §17–19. Docs read 2026-11-25 (developers.cloudflare.com: wrangler configuration and commands, Durable
Objects namespace/state/WebSocket hibernation/SQLite storage/limits, D1 prepared statements and migrations, Workers
testing; hono.dev; GitHub OAuth web flow; arctic 3.7 type definitions). Versions: wrangler 4.168, workerd
1.20261123, hono 4.13.22, @hono/zod-validator 0.9.1, arctic 3.7.0.

## Contract (as documented)

- `wrangler.jsonc` is recommended; Durable Objects need a `migrations` entry with `new_sqlite_classes`; bindings
  (`durable_objects`, `d1_databases`, `vars`) are **not inherited** by `env.*` and must be repeated. From
  `compatibility_date` 2026-08-04 `nodejs_compat` is on by default. `wrangler types` writes
  `worker-configuration.d.ts`.
- Durable Objects: `extends DurableObject` from `cloudflare:workers`; `env.X.getByName(name)`; hibernation API:
  `ctx.acceptWebSocket(ws, tags)`, `webSocketMessage/Close`, `ctx.getWebSockets()`, attachments ≤ 16 KiB via
  `serializeAttachment`; SQLite via `ctx.storage.sql.exec`; alarms via `ctx.storage.setAlarm`. Received WebSocket
  messages up to 32 MiB.
- D1: `prepare(sql).bind(...).first/all/run`, `batch` is one transaction; migrations via
  `wrangler d1 migrations apply <db> --local|--remote`.
- `@cloudflare/vitest-pool-workers` is deprecated (renamed `@cloudflare/vitest-plugin`), and DO WebSockets don't
  work with its per-file storage isolation. wrangler's `createTestHarness` runs the Worker in workerd for Node tests.

## Decision

- `apps/cloud`: Hono Worker under `/v1` with zod-validated inputs and `{ error: { code, message } }`; one
  `RepoRoom` Durable Object per repository hosting the pure `@lanekeeper/room` (hibernatable WebSockets, the room
  state in the object's SQLite (one row per entity) after every change, alarms for claim expiry and lane ageing); D1 for users, orgs,
  memberships, repos, tokens, device codes, web sessions, clash history, CI reports and billing seats.
- **No Drizzle** (deviation from PLAN.md §18): queries go through a four-method `Db` interface (`first/all/run/batch`)
  with a D1 adapter, so the self-hosted Node server (M13) runs the same SQL on SQLite. Migrations are plain SQL
  applied with `wrangler d1 migrations`.
- Auth: API tokens `lk_live_` + 32 base62, stored as SHA-256, scopes `sync/ci/read/admin`; org-scoped tokens only act
  on their org. Web sessions: random id in an HttpOnly, SameSite=Lax cookie (`__Host-` when served over HTTPS),
  stored hashed, 30-day rolling; mutating session requests need `X-CSRF-Token`. CLI device flow in the RFC 8628
  shape (10-minute codes, 5 s interval, `slow_down`, one-time consumption) issuing `sync read` tokens. GitHub OAuth
  for the dashboard via arctic. `POST /v1/auth/dev-login` exists only when `DEV_LOGIN=1` and the request is for
  localhost (tests and local development).
- The Worker authenticates the room WebSocket and forwards identity in `X-LK-*` headers it sets itself (client-sent
  ones are removed). The room overwrites lane owners with the signed-in login, and each socket may only act for
  lanes of the machine it said hello as.
- Sync protocol (`@lanekeeper/protocol` `sync.ts`): every client message has an id; the room acknowledges and
  remembers the last 500 ids per machine, so the daemon's SQLite outbox can replay after being offline. Lane ids in
  the room are `hex16(machineId:localLaneId)`. Change sets lose signature text and local ranges before they leave
  (`SyncedChangeSetSchema` strips them). Claim ids are derived from the message id, so a claim made offline keeps
  its id once the room accepts it; a replayed claim the room refuses is revoked locally.
- The daemon's outbox (review, 2026-11-28): only the newest queued `lane_update` of a lane and the newest
  `claim_renew` of a claim are kept (each edit renews the session's claims, so an outage used to queue one per
  edit). An ack removes exactly the message it names. On `rate_limited` for a queued message the client keeps the
  socket, waits (doubling from the reconnect minimum; the protocol has no retry hint), and resends only the
  refused messages, one at a time and oldest first, before anything newer. After a `room_state` it doesn't resend
  lanes the room already holds with the same content (a hash of the lane and change set without owner and
  timestamps), and the reconnect backoff starts over only once the outbox has gone through. A user whose lanes
  total more than the room's 8 MB byte burst used to reconnect forever; with ~9 MB of lanes against the self-host
  room it now finishes in about 4 s without reconnecting. A `claim_create` the room answers with an error (its
  claim limits) is reported to the CLI/MCP caller as refused (`{ ok: false, reason }`), and a provisional claim
  whose refusal arrives after the 3 s wait is revoked. A change set over the room's per-lane cap is trimmed
  before it is sent with the protocol's `shrinkChangeSet` (so the room keeps what this machine chose, and the
  fingerprint matches its copy), and the trim is logged; the room's `warning` messages are logged as warnings,
  and a server message type the daemon doesn't know is skipped (logged), not treated as malformed.
- The daemon's engine runs the same rules over its own lanes plus other machines' change sets and claims, and keeps
  the clashes that involve one of its lanes (one engine everywhere). With sync connected, exclusive claims are
  arbitrated by the room.
- Sync starts when the repository's config has `sync.enabled: true`, this machine is linked (`lk sync on --org`,
  `.git/lanekeeper/sync.json`) and signed in (`lk login`, `~/.lanekeeper/credentials.json`, mode 0600). The
  repository is identified by a hash of its normalized origin URL.
- Rooms use the default rules config: a repository's `.lanekeeper/config.yml` stays on developers' machines.
- Security review (M10) outcomes:
  - A machine id is bound to the user who first used it in a room; a socket speaks for one machine; `hello` can't
    take over another machine's lane ids; only a machine with a lane in a clash can acknowledge it.
  - Org-scoped tokens can't list, mint or revoke tokens or create orgs, and see only their org.
  - The room persists one row per lane, change set, claim and clash **before** replying; if storing fails the
    in-memory change is dropped and the client gets an error (its outbox keeps the message). Messages are capped
    at 1.5 MB (bytes), rooms at 200 machines and 50 lanes per machine.
  - Text other machines show to agents (labels, branches, intents, paths, symbol names) must be single lines
    without control characters and is length-bounded; timestamps must be ISO datetimes.
  - Sockets re-check their token and membership every 60 s and close when revoked. A browser session may open a
    room only with `Origin` = the dashboard.
  - Claim renewals and session-end releases reach the room; a replayed `claim_create` gets its original answer.
  - `sync.hashedSymbols: true` keeps sync off (fails closed) until hashing exists.
  - The repo key is an unsalted hash and `displayName` (org/repo) is sent: the server does learn which repository
    is linked; the docs say so.
- Security review (2026-11-28) outcomes:
  - No default team server. `api.lanekeeper.dev` isn't a domain Lanekeeper owns (ADR 0022), so a built-in default
    would hand device-flow logins, tokens and lane data to whoever registers it. The server is `--server`, else
    `LANEKEEPER_API_URL`, else the one server this machine is signed in to; otherwise `lk login`/`lk sync` fail
    with "No team server configured: pass --server <url> or set LANEKEEPER_API_URL (the hosted Lanekeeper
    service isn't open yet)". The Action's `cloud-api-url` has no default either (ADR 0009).
  - Session intents (the first characters of each prompt) are sent only when the developer opts in on their own
    machine: `shareIntents: true` in the clone's `.git/lanekeeper/sync.json`. `sync.shareIntents` in the
    committed config is ignored (logged once per daemon), since a merged change or a checked-out branch would
    otherwise start sending everyone's prompts. Intents are synced as one line of at most 120 characters.
  - Other machines' strings are data in agent text (ADR 0007): the daemon keeps remote lane names, branches and
    logins to git-ref characters (≤ 60) and intents to one line (≤ 120) as it mirrors the room.

## Consequences

- Verified locally in workerd (wrangler test harness, real WebSockets from Node): API and device flow (4 tests),
  room over WebSockets (3), the CLI (`lk login` with a confirmed code, `lk sync on`, the daemon reaching "online"),
  and the M10 gate: two machines (separate clones, engines, stores and sync clients) see each other's lanes and
  the R2 clash within 2 s, the room arbitrates an exclusive claim across them, and a machine that was offline
  replays its outbox on reconnect (3/3 runs).
- **Unverified:** nothing has been deployed to Cloudflare (account, D1 databases and secrets are human steps,
  SETUP.md); GitHub OAuth against real GitHub; Cloudflare limits on real infrastructure.
- Not done yet: rate limiting per token (M13 hardening), tokens in the OS keychain (file with mode 0600 for now),
  invites and member management (M11 dashboard), hashed-metadata mode (M13), notifications queue (M11 Slack).
