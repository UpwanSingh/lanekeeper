---
title: Self-hosting
description: "Run the Lanekeeper team server inside your own network with Docker Compose: sign-in, team sync, the dashboard and the API on your own hardware."
availability: Preview
---

The self-hosted server runs the same API and the same team sync as the hosted service, on Node with SQLite.
Sign-in, organizations, members and invites, API tokens, single sign-on, Slack, billing, policies, pull-request
checks and live team sync (each machine's lanes, clashes and claims) all work. It runs on a single node: rooms and
rate limits live in that process.

Self-hosting is part of the [Enterprise plan](/pricing). The server's code is proprietary: its source is in the
repository so you can review it, but running it needs an Enterprise agreement. Write to
[sales@lanekeeper.dev](mailto:sales@lanekeeper.dev). Every organization on a licensed server has all the Enterprise features; the
license sets the number of seats.

## Run it

From the repository root:

```sh
API_URL=https://lanekeeper.internal \
APP_URL=https://app.lanekeeper.internal \
SECRETS_KEY="$(openssl rand -base64 32)" \
docker compose up -d
```

Data lives on the `lanekeeper-data` volume: the API's SQLite database, one file per repository's room under
`rooms/`, and the daily audit log archives under `audit/`. Schema changes apply on start. The image runs as an
unprivileged user and has a health check (`/v1/health`).

| Variable | Meaning |
|---|---|
| `API_URL` | The server's public URL. |
| `APP_URL` | Where the dashboard is served (CORS, and the origin sign-ins must come from). |
| `SECRETS_KEY` | 32+ random characters; encrypts stored secrets. Needed for SSO and Slack. |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | A GitHub OAuth app, for GitHub sign-in. |
| `TRUST_PROXY=1` | Only behind a reverse proxy that appends the client to `X-Forwarded-For`, so rate limits apply per client. |
| `PORT` | The published port (default 8080). |
| `LANEKEEPER_BIND` | The host address the port is published on (default `127.0.0.1`, this machine only). |
| `LOG_REQUESTS=0` | Stop the one-JSON-line-per-request log on stdout. |
| `LANEKEEPER_LICENSE` | Your license text (or save it as `license.key` on the data volume). |

Point everything at it: `lk login --server https://lanekeeper.internal`, the GitHub Action's `cloud-api-url`, and
the dashboard's `VITE_API_URL`.

## License

Your Enterprise agreement comes with a license: one line of text that starts with `LK1.`. Set it as
`LANEKEEPER_LICENSE`, or save it as `license.key` on the data volume (`/data/license.key`). The server checks it
when it starts, offline, and logs whose license it runs under and until when. Nothing is sent anywhere.

- **Seats.** A seat is a person who belongs to at least one organization on the server. When every seat is taken,
  adding someone new (creating an org, accepting an invite, single sign-on or SCIM) is refused with
  `403 seat_limit`. Members already on the server keep working; removing a member frees their seat.
- **Renewal.** After the expiry date the server keeps starting for 14 days, then stops until the new license is in
  place.
- **Evaluation.** Without a license the server runs with every feature and at most three people, so you can try it
  first.
- A license that has been edited or doesn't verify stops the server, with the reason in its log.

## Network

The server speaks plain HTTP, so Compose publishes it on `127.0.0.1` only: put a TLS reverse proxy on the same
host in front of it and set `TRUST_PROXY=1`. Only if the proxy runs on another machine, set `LANEKEEPER_BIND` to an
address it can reach (`0.0.0.0` for all) and firewall the port to the proxy. Org admins can set an SSO issuer: the server refuses internal IP addresses, but it can't tell
that a public DNS name resolves to an internal one. If admins aren't fully trusted, limit the server's outbound
access.
