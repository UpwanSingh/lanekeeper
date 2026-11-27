---
title: Self-hosting
description: Run the Lanekeeper team server inside your own network.
availability: Preview; the room (live team sync) is hosted-only for now
---

The self-hosted server runs the same API as the hosted service, on Node with SQLite. Sign-in, organizations,
members and invites, API tokens, single sign-on, Slack, billing, policies and pull-request checks all work. Live
team sync (the room) is hosted-only in this release: the server answers it with "not supported", and the
dashboard's overview shows no live counts.

## Run it

From the repository root:

```sh
API_URL=https://lanekeeper.internal \
APP_URL=https://app.lanekeeper.internal \
SECRETS_KEY="$(openssl rand -base64 32)" \
docker compose up -d
```

Data lives in SQLite on the `lanekeeper-data` volume, and schema changes apply on start. The image runs as an
unprivileged user and has a health check (`/v1/health`).

| Variable | Meaning |
|---|---|
| `API_URL` | The server's public URL. |
| `APP_URL` | Where the dashboard is served (CORS, and the origin sign-ins must come from). |
| `SECRETS_KEY` | 32+ random characters; encrypts stored secrets. Needed for SSO and Slack. |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | A GitHub OAuth app, for GitHub sign-in. |
| `TRUST_PROXY=1` | Only behind a reverse proxy that appends the client to `X-Forwarded-For`, so rate limits apply per client. |
| `LOG_REQUESTS=0` | Stop the one-JSON-line-per-request log on stdout. |

Point everything at it: `lk login --server https://lanekeeper.internal`, the GitHub Action's `cloud-api-url`, and
the dashboard's `VITE_API_URL`.

## Network

Put it behind TLS. Org admins can set an SSO issuer: the server refuses internal IP addresses, but it can't tell
that a public DNS name resolves to an internal one. If admins aren't fully trusted, limit the server's outbound
access.
