# 0017 — Observability: request logs, error reports, product analytics

- Status: accepted
- Date: 2026-11-27
- Milestone: M14 (follow-up)

## Context

PLAN.md §31: structured JSON logs (request id, org, route, latency), Sentry for exceptions in the API and the
dashboard, PostHog for the dashboard (respecting DNT), a health endpoint and an uptime check. Principles that bear on
it: code never leaves the machine, fail open, and the privacy page lists exactly what is sent.

Sources (retrieved 2026-11-27): Sentry for Cloudflare, React and Node (docs.sentry.io, SDK v11); Sentry's envelope and
transport docs (develop.sentry.dev: DSN → `{scheme}://{host}{path}/api/{project}/envelope/`, auth by
`sentry_key` in the query, `application/x-sentry-envelope` or `text/plain`); PostHog's capture API
(posthog.com/docs/api/capture: `POST /i/v0/e/` with `api_key`, `event`, `distinct_id`; `$process_person_profile:
false` for anonymous events; US `us.i.posthog.com`, EU `eu.i.posthog.com`) and posthog-js options.

## Contract

- Sentry v11 SDKs collect user identity, IP addresses, cookies, headers, bodies and query parameters by default
  (`dataCollection` defaults; `sendDefaultPii` is deprecated), and `@sentry/cloudflare` needs `nodejs_compat`.
- An envelope is a header line (`event_id`, `sent_at`), an item header (`type: "event"`, `length`) and one event.
- PostHog drops events without `event` or `distinct_id` but still answers 200.

## Decision

- **No vendor SDKs.** `@lanekeeper/protocol/report` builds the wire formats (pure TS, plain string parsing):
  `parseDsn`, `errorEnvelope` (type, message ≤ 1,000 chars, stack frames oldest first without query strings, tags),
  `safeUrl` (no query or fragment; path segments of 20+ id characters become `:id`) and `pageviewEvent` (anonymous).
  The API, the self-hosted server and the dashboard send them with `fetch`. What is sent is exactly what the privacy
  page lists, and the same code serves all three hosts.
- **Request log** (shared Hono middleware, both hosts): one JSON line per request with id (Cloudflare's `cf-ray`, else
  a UUID; returned as `X-Request-Id`), method, route pattern (`hono/route` `routePath(c, -1)`), org (set when a
  handler resolves it), status and latency. `LOG_REQUESTS=0` turns it off; the self-host no longer logs separately.
  Unhandled errors log a JSON line with the stack and go to Sentry with `route` and `request_id` tags only.
- **Dashboard:** `VITE_SENTRY_DSN` / `VITE_POSTHOG_KEY` / `VITE_POSTHOG_HOST` at build time. Errors from
  `window.error`, `unhandledrejection` and React 19's `onUncaughtError`/`onRecoverableError`, sent as `text/plain`
  (no CORS preflight) with `page` (path without query or ids) and `source` tags. Pageviews on each in-app navigation
  with a random id kept in memory (a full page load starts a new one); none when the browser sends DNT or Global
  Privacy Control. No cookies or storage, so no consent banner.
- Fixed on the way: the CI-report route's Slack alert called `c.executionCtx.waitUntil`, which throws on Node, so a
  breaking report returned 500 on the self-host. Background work now goes through `inBackground(executionContext(c), …)`.

## Consequences

- No sampling, breadcrumbs, release health or session replay; adding those means revisiting this (or the SDKs with
  `dataCollection` locked down).
- Tested: the builders (protocol), a forced 500 on the self-host reaching a mock Sentry with only the route pattern and
  request id (no query, cookie or user), and in Chromium the dashboard's pageviews (no queries or ids, one id per page
  load, none under Global Privacy Control) and a thrown error's report. Not verified against real Sentry or PostHog
  accounts; PostHog's CORS behaviour for browser calls is assumed from posthog-js (its docs don't state it).
