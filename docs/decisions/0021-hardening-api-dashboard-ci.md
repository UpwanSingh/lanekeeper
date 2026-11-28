# 0021 — Hardening: API and dashboard headers, flood limits, live access, CI supply chain

- Status: accepted (the pre-launch audit's API fixes are ADR 0024)
- Date: 2026-11-28
- Milestone: follow-up to M10, M11, M13 and ADR 0020 (website)

## Context

ADR 0020 gave the website a hashed CSP and the usual headers. A security pass over everything a visitor or an
attacker can reach (website, dashboard, API, room, CI) found the rest had gaps:

- The dashboard, which holds a signed-in session, had no security headers at all on Cloudflare Pages: any site
  could frame it (clickjacking on actions such as removing a member or revoking a token), and nothing kept it out
  of search results.
- The API set no security headers and read request bodies of any size (Workers caps them at 100 MB; the Node
  self-host had no cap), so a few large requests could tie up memory.
- The rate limiter (ADR 0014) is a token bucket per Worker isolate. Cloudflare runs many isolates, so it paces one
  abuser hitting one isolate but is no flood guard.
- A room socket could send messages as fast as it liked; every one is applied, persisted and broadcast.
- A dashboard socket was never re-checked after it opened: signing out, removal from the org or a revoked token
  only took effect when that socket sent a message, which a watching dashboard rarely does.
- Workflows used actions by mutable tag (`@v5`), and checkouts left the job token in `.git/config` for every later
  step (zizmor `unpinned-uses`, `artipacked`).

Sources (retrieved 2026-11-28): Cloudflare Workers rate limiting binding
(developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit: GA, `ratelimits` in wrangler config, period
10 or 60 s, counted per Cloudflare location and eventually consistent); Cloudflare Pages `_headers`; RFC 9116
(security.txt); Hono's `bodyLimit`. Checklists: OWASP Top 10:2025 and ASVS 5.0 via the `owasp-security` skill
(agamm/claude-code-owasp, MIT) and Trail of Bits' `sharp-edges` skill (trailofbits/skills, CC-BY-SA-4.0), both
vendored under `.claude/skills`. Scanners run: zizmor, actionlint, semgrep (registry rulesets for TypeScript,
JavaScript, Node, secrets, GitHub Actions, Dockerfile), gitleaks over the full history, osv-scanner on the lockfile.

## Decision

- **Dashboard headers** (`apps/dashboard/headers.ts`, a Vite plugin): the build hashes the one inline script in
  `index.html` and writes `dist/_headers`. The CSP allows `'self'` plus that hash for scripts, connects only to
  `VITE_API_URL` (HTTPS and its WebSocket origin) and to Sentry/PostHog when they are switched on, and forbids
  framing (`frame-ancestors 'none'`, `X-Frame-Options: DENY`). `form-action` is `'self'`, the API and `https:`:
  the SSO form posts to the API, which redirects to the org's own identity provider, and browsers check that
  redirect against `form-action` too. It also sends HSTS, `nosniff`, `Referrer-Policy:
  strict-origin-when-cross-origin` (not `no-referrer`, under which the SSO form post carries `Origin: null` and the
  API refuses it), a closed `Permissions-Policy`, COOP and `X-Robots-Tag: noindex, nofollow`. Styles allow `'unsafe-inline'` because React sets style attributes for the
  lane map; scripts never do. Verified by loading the built dashboard in Chrome under that header: it renders, the
  theme script runs, no CSP violations.
- **API headers and body limit** (`apps/cloud/src/app.ts`): every answer except a WebSocket upgrade gets
  `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; base-uri 'none'`, `nosniff`,
  `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-site`,
  `Cache-Control: no-store` unless a route set one, and HSTS when the API is served over HTTPS. CORS runs before the
  limits below, so the dashboard can read their 413 and 429 answers. Request bodies are capped at 1 MiB (`MAX_BODY_BYTES`) before they are read; the largest legitimate body, a usage upload at its
  schema's 2,000 rows, is well under it. Same code on Workers and the self-host.
- **Edge flood guard** (`edgeRateLimit` in `ratelimit.ts`): on staging and production the `EDGE_LIMITER` binding
  allows 600 requests a minute per client address per Cloudflare location, in front of every route except Paddle's
  webhook (all customers' events come from Paddle's few addresses). Sized far above a person or an office behind
  one NAT; the per-route buckets still pace the sensitive routes. Without the binding (local, tests, self-host) or
  when it throws, requests go through and the failure is logged: a limiter must not take the API down.
- **Room message limit** (`room-core.ts`): 200 messages at once, then 20 a second, per user and machine. Past it the
  socket gets `rate_limited` with the message id; the sync client keeps the message in its outbox and reconnects with
  backoff (review fix #26), so nothing is lost.
- **Live access is re-checked before every change**: the API passes the dashboard session's hash to the room
  (`X-LK-Session`, set only by the API like the other identity headers). Before the room applies a message or an
  alarm, every socket whose last check is older than 60 s is re-checked in parallel (membership, token or session,
  plan) and closed with 4001/4002 if it no longer qualifies, so a signed-out or removed user is gone before the
  broadcast. The check runs before applying, never between apply and broadcast: on a Durable Object an await there
  would let another message's delta overtake this one. A failed check is logged and the socket kept until the next
  check (fail open). `ROOM_RECHECK_MS` exists only so the test doesn't wait a minute.
- **CI supply chain**: every third-party action is pinned to a full commit SHA with its version as a comment (latest
  release of the major already in use), Dependabot (`.github/dependabot.yml`) proposes pin updates weekly, and
  checkouts set `persist-credentials: false` except the two that need the token afterwards (the dogfood Action
  fetches other PRs' heads from origin; changesets pushes the version branch), each marked with the reason and a
  zizmor ignore. zizmor: 0 high or medium findings (was 39 high, 9 medium).
- **Reviewed before push** by an independent reviewer, which found that `no-referrer` and a narrow `form-action`
  broke SSO sign-in in Chrome (reproduced with a form-post probe), that re-checking sockets between apply and
  broadcast could reorder deltas or drop a broadcast on a D1 error, and that the limits answered without CORS
  headers. All four are fixed as described above.
- **Website** (ADR 0020 additions): `/.well-known/security.txt` (RFC 9116) built with `Expires` a year after each
  build, checked by the site audit; `browsing-topics=()` added to `Permissions-Policy`; two short titles made
  descriptive. The vulnerable `fflate` 0.7.3 (GHSA-px8p-9vwx-vf98, build-time only, via satori) is overridden to
  0.7.5; osv-scanner now reports no known vulnerabilities.

## Not done here (needs the Cloudflare account or a product decision)

- Cloudflare zone settings: WAF managed rules, a rate-limiting rule on `api.` in front of the Worker, Bot Fight
  Mode, and "Always Use HTTPS". DDoS mitigation for Pages and Workers is on by default. See SETUP.md.
- HSTS preload (hstspreload.org) is a one-way commitment for the whole domain; not set.
- SCIM `DELETE` removes the SCIM user row, so a deprovisioned person could come back through just-in-time SSO if
  the IdP still lets them sign in. Whether SCIM deprovisioning should also block JIT is a product decision.
- Plain names from a plain-mode machine in a room that also has hashed-mode machines are stored and broadcast to
  everyone (the cross-model review's finding). Rooms compare lanes only within a key group (ADR 0019), but they
  don't refuse plain lanes; doing so changes who can join a room, which is a product decision.
