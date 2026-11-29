# 0027 — IndexNow on website deploys

- Status: accepted
- Date: 2026-11-29

## Context

A new domain waits days to weeks for crawlers. IndexNow lets a site tell search engines which URLs changed. Bing's
index also feeds Copilot and ChatGPT search, so it matters for AI answers as well as classic search. Google doesn't
take part; Search Console and the sitemap stay the way to reach it.

## Contract (indexnow.org/documentation and /faq, read 2026-11-29)

- Key: 8–128 characters of `a-z A-Z 0-9 -`, in a UTF-8 file `/<key>.txt` at the host's root whose content is
  exactly the key. One key per host. It is public by design.
- Submit: `POST https://api.indexnow.org/indexnow`, `Content-Type: application/json; charset=utf-8`, body
  `{ host, key, keyLocation?, urlList }`, at most 10,000 URLs per request. One endpoint shares with every
  participating engine (Bing, Yandex, Seznam, Naver, Yep, Amazon).
- Responses: 200 received; 202 received, key check pending; 400 bad format; 403 key not valid; 422 URLs not on
  the host or key doesn't match the schema; 429 too many requests (honour `Retry-After`).
- Use: only URLs that were added, changed or removed; don't resubmit unchanged ones (wait at least 10 minutes
  before resubmitting the same URL); exact rate limits aren't published. Submission doesn't guarantee indexing.

## Decision

- Key `101ad597ac7022ae9c7fb0ebc9901b8d`, file `apps/web/public/<key>.txt`, constant in `apps/web/scripts/indexnow.ts`.
- `pnpm deploy:web` runs `indexnow.ts snapshot` after the build and before `wrangler deploy`: every sitemap URL whose
  built HTML differs byte for byte from what the host serves now, plus URLs in the live sitemap the build no longer
  has. (The live HTML matches the build exactly when nothing changed: the site is static and `no-transform`.) After a
  successful deploy, `indexnow.ts submit` sends that list in one request for SITE_URL's host only.
- Fail open: 10 s timeouts; any error is logged and the deploy goes on; the shell lines can't stop the deploy.
- Each live-page fetch gets one retry on a network error, and Node's per-address connect attempt is raised from
  250 ms to 2 s: on a network without IPv6, a cold IPv4 connect to the dual-stack host sometimes took longer than
  250 ms and every attempt was dropped (the first deploy's snapshot failed that way while the host was up).
- Markdown mirrors and `llms*.txt` aren't in the sitemap and aren't submitted (the mirrors are `noindex`).

## Consequences

- The first deploy with the key submits every page whose HTML changed in that deploy; later deploys send only
  what changed.
- Rotating the key means a new file and constant; submissions with the old key get 403 until engines re-check.
