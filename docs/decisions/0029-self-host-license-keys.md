# 0029 — Self-host license keys

- Status: accepted
- Date: 2026-11-30
- Follows: PLAN.md §27 ("license key check: offline-verifiable signed license, Ed25519"), ADR 0026 (open core)

## Context

`apps/server` is proprietary (ADR 0026): self-hosting is an Enterprise feature that needs an agreement. The server
didn't check anything, so the restriction was legal only. Self-hosting exists for teams that can't send metadata
out, so the check can't call home.

## Decision

- **Format.** `LK1.<base64url payload>.<base64url signature>`. The payload is strict JSON: `id`, `licensee`,
  `seats` (1–100,000), `issued` and `expires` (`YYYY-MM-DD`). The signature is Ed25519 over the bytes
  `LK1.<payload>`, so the version prefix is signed too.
- **Keys.** The owner's private key stays on the owner's machine; `scripts/license/issue.ts` signs with it and
  checks each license against the public key the server ships with before printing it. The public key is a
  constant in `apps/server/src/license.ts`.
- **Where.** `LANEKEEPER_LICENSE`, else the file `LANEKEEPER_LICENSE_FILE`, else `license.key` beside the database.
  Checked once at start-up, offline.
- **Outcomes.** Verified: runs with the licensed seats. Past the expiry date: keeps starting for 14 days (logged),
  then refuses. Edited, wrongly signed or malformed: refuses to start, saying why, because running unlicensed by
  accident would hide the problem. No license at all: an evaluation with at most 3 users, so a team can try it.
- **Seats.** A seat is a person who belongs to at least one organization. A TEMP trigger on the server's SQLite
  connection refuses a new `memberships` row for someone not yet in any org once the seat count is reached. It
  covers every way people join (creating an org, invites, SSO just-in-time, SCIM) without touching the shared routes
  or schema; the shared error handler maps the trigger's error to `403 seat_limit`. Members are never locked out,
  and removing a member frees the seat. Accounts that signed in but belong to no org don't count; they can't do
  anything until they join one.
- **Scope.** The check sits in the server's CLI entry (what the Docker image runs); `startServer` takes the
  resulting seat limit, so tests and embedders pass one explicitly. The source is available to licensees, so this
  is a clear technical boundary backing the agreement, not DRM.

## Consequences

- Customers need a license file or variable to go past 3 users; renewals need a new license before the grace ends.
- Losing the private key means re-keying: a new public key in a release and new licenses for everyone.
- Seats count current members, not monthly active developers (the cloud bills those); an administrator frees a
  seat by removing someone from their organizations.
