# 0025 — Team room limits: bounded work, memory and writes per room

- Status: accepted
- Date: 2026-11-28
- Milestone: follow-up to M10 (cloud core), M13 (self-host) and ADR 0021 (hardening)

## Context

A pre-launch availability audit (findings AV-1 to AV-6, AV-9 to AV-12, and AUTHZ-7 from the authorization audit)
showed that one member of an org (any GitHub account can start a trial org) could wedge or brick a team room:

- R4 compared every hunk of one lane's file with every hunk of the other's, so two lanes with 24,000 hunks in one
  file cost 3 s per recompute, on every later message from anyone (AV-1).
- Globs compiled to backtracking regexes: `**/**/…/zzz` (45 characters) took 440 ms against one path, a policy
  rule with 18 such segments 55 s; `*a*a*a*a*z` was polynomial-explosive. Claim targets had no length cap and no
  plain-text check (AV-2, AV-11).
- A room had no bound on claims, bytes or clashes: one machine's 50 lanes put 82 MB in the Durable Object and made
  a 69 MB `room_state`, sent on every hello and `watch` (AV-3); one message could open 20,000 clashes, each written
  to the audit log and clash history in D1 (AV-4).
- Machine ids are chosen by the client and were never forgotten, so 200 made-up ids locked a room, and the
  per-socket rate limit multiplied with them (AV-5).
- The Node self-host queued every frame before the rate limit, and never closed a room (AV-6).
- Each due socket cost 4 D1 queries per message, failures kept the socket, and sockets were unbounded (AV-9). The
  rate limit counted messages, not bytes (AV-10). A failed send was logged and the client silently missed a
  version (AV-12). Turning on enforced SSO did not close room sockets opened before (AUTHZ-7).
- A review of those fixes found: the caps were room-wide only, and lanes aged by the client's `lastActivityAt`, so
  one member's four hellos with lanes dated 2099 filled the room for good (a removed member's lanes were never
  dropped); a change set over the per-lane cap was refused, leaving the lane's stale one in the room; the self-host
  closed sockets during ordinary reconnect bursts; a user's old machines with lanes blocked new ones for 14 days.
- A second review found: a machine the room forgot to make room for its user's newer one kept its socket, and the
  room still applied what it sent, so a member's 14 sockets put 200 lanes in the room past their 50 (the caps
  count only registered machines, and the removal of a member found none of those lanes); the self-host and the
  Durable Object applied messages from a socket closed while they waited; lanes stored dated in the future before
  the clamp were never clamped.

Platform facts relied on (developers.cloudflare.com/durable-objects/platform/limits/, retrieved 2026-11-28):
received WebSocket messages up to 32 MiB (the page lists no limit for sent ones); 30 s default CPU per request for
SQLite-backed objects; 8 MB per string, BLOB or row. The 128 MB isolate memory limit and the free plan's 10 ms CPU,
100,000 D1 rows written a day and 50 subrequests per invocation are from the Workers limits page as the auditor
cited them; none of these were measured in workerd.

## Decision

**Detection is near-linear** (`packages/rules`). Each file's hunks are sorted and merged once (cached per change
set) and two files are compared with one sweep that stops at the first contact. Per-lane indexes (files by path,
edits and API changes by symbol and name, migrations by directory and sequence or table) make a lane pair cost
about the smaller lane's size. `detectClashes` takes optional `only` (compare only pairs and claims a change
touches), `maxPerPair` and `maxListed`; the defaults keep the daemon, CI and bench output unchanged (`pnpm bench`:
same numbers).

**Globs match in linear time.** The glob is parsed exactly as the old regex translation read it and run as a
Thompson automaton (at most path length × glob size steps), with a literal prefix and suffix check first. A
property test compares it with the old translation on thousands of random globs and paths. Compiled globs are kept
in an LRU of 1,000.

**Schema limits** (`packages/protocol`): a glob in a policy or config file is at most 512 characters and 64
segments (`GlobSchema`); a claim target is one plain line of at most 2,048 characters (hashed globs are longer) and
64 segments. Synced hunks are collapsed, not refused: past 1,000 per file and 20,000 per change set, touching
hunks merge first (no line lost), then the closest neighbours, so R4 may over-report for such an edit but never
miss one. Existing caps stay: 20,000 files, 20,000 symbol changes, 50,000 references, 1.5 MB per message.
The per-lane change set cap (`MAX_CHANGE_SET_BYTES`, 1,000,000 serialized characters) and `shrinkChangeSet` live
here too, so the daemon can trim before sending.

**Room limits** (`packages/room`): 200 machines, 10 machines per user, 50 lanes per machine, 200 lanes, 20 claims
per lane, 100 claims, 10,000,000 bytes of lanes, change sets and claims. Each member's machines together hold at
most a quarter of the room: 50 lanes, 25 claims, 2,500,000 bytes, so one member can't fill a room on their own.
Over a cap the message is refused with `bad_message` and a sentence naming the cap. A new
machine past the user's 10 replaces that user's least recently seen machine without lanes, or else their least
recently seen machine with lanes unseen for an hour (an old devcontainer; its lanes and claims leave with it);
never another user's machine with lanes, and never a machine with an open socket (the host passes the connected
machines in), so connected machines can't evict each other by reconnecting: an 11th connected machine is refused
with `rate_limited`. A machine the room doesn't know (forgotten, removed, or never said hello) may send only
`hello`, `ping`, `watch` and `clash_ack` (checked against the user, as the dashboard sends it); anything else is
refused with `forbidden` ("this machine was forgotten; reconnect"), and the room core closes the socket of every
machine the room forgets (4003), so the client reconnects and says hello again. A change set over the per-lane cap is not refused: the room stores and
broadcasts `shrinkChangeSet`'s copy (every file with its hunks, collapsed to 100, 10, then 1 per file if needed,
then the files that fit; then special changes and uses as far as they fit; symbol changes all or none, since a
partial list could read as a removal) and replies with a `warning` (`change_set_trimmed`, naming what was left
out) before the ack. Refusing kept the lane's previous change set, so teammates silently missed the new edits'
clashes. Clashes: at most 20 per rule per lane pair, 20 uses or files listed in one, 500 per room (most severe
kept). A lane's `lastActivityAt` is the client's only if it is not later than the room's receive time (otherwise
the receive time), so a client can't postpone ageing or forgetting by dating lanes in the future; a lane stored
in the future before this clamp makes the next alarm due at once, and the alarm clamps it. Lanes quiet for
14 days leave the room; machines without lanes unseen for 14 days are forgotten (also in storage). A change recomputes only what it can affect:
pairs with the changed lanes, new or removed claims, and every claim of a lane that left, was relabeled or changed
key. A property test checks after every step of random sessions that a full recompute would change nothing.

**Room core** (`apps/cloud/src/room-core.ts`, both hosts):

- Rate limits: per user and machine 200 burst / 20 a second (as before), per user across machines 400 / 50, and
  per user 8 MB burst / 1 MB a second of message bytes.
- Connections: 200 per room, 20 per user (refused with 429 before the upgrade).
- The full room state goes to a socket once (hello or watch); a second request is refused.
- Access re-check: one query joins membership, the token or session, and the org's SSO connection; the plan is
  read once per window for the room. A member whose sign-in didn't come through the org's enforced SSO is closed
  with 4001, owners exempt, as `requireSsoIfEnforced` rules on the API. At most 20 due sockets are re-checked per
  message or alarm (oldest first); the rest keep receiving until their turn, which comes with the next messages.
  A re-check that can't reach the database keeps the socket once (availability), and closes it after three in a
  row (1011), since a reconnect goes through the API's full check. The same query reads membership as the outer
  row: a user no longer in the org has every machine dropped from the room (lanes and claims with them, stored and
  broadcast) and their other sockets closed; a revoked token or ended session drops only that socket's machine.
- A message whose socket was closed while it awaited the access checks (another message's check removed its user,
  say) is dropped before the room applies it, so it can't put back what the removal took out. Both hosts tell by
  the socket's ready state (`isOpen`), not by whether it is still listed: `ws` and the Durable Object list a socket
  the room closed until the closing handshake ends.
- Sends: a send that throws, or a message over 30 MB, closes that socket (1011) so it reconnects and resyncs; the
  others still get the message.
- Clash history and audit: clash changes go to a `clash_log` table in the room's own storage in the same
  transaction as the clashes, one row per clash (later changes replace earlier). They are written to D1 at most
  once a minute (the first change in a quiet room at once), at most 100 clashes per flush, history first (upserts,
  safe to repeat), then the audit events. A clash that opened and resolved between flushes leaves no record; one
  that resolved and reopened is not audited again. At most 5 Slack alerts per message or alarm.

**Self-host** (`apps/server/src/room.ts`): a socket may have 12 MB of messages waiting for its room; past that it
is closed with 1008. Past 256 waiting messages (above the room's burst of 200) each further message is answered
with `rate_limited` and its id, unapplied, as the Workers room answers a client past its rate limit, and the socket
stays open. While any message waits the socket is paused, which stops `ws` reading from TCP but not delivering
frames it has already read, so it bounds nothing by itself (a reconnect burst of 33 small messages used to close
the socket under the old 32-message bound). Messages a socket queued are skipped once it is closing or closed
(its ready state is no longer OPEN), including when the room closed it: `ws` emits "close", and the room stops
listing the socket, only after the closing handshake, so checking the list let queued messages through. A
file-backed room with
no sockets and no work for 10 minutes is closed with its SQLite handle and reopened from its file on the next
request, which first runs the alarm to catch up.

## Measurements

Apple M-series, Node 24, the real `Room` and `ClientMessageSchema` (scripts in the audit's scratch directory,
`worst.ts` added): before → after.

- Auditor's AV-1 case (two lanes, one file, 24,000 interleaved hunks): second update 3,043 ms → 4 ms (the hunks
  collapse to 1,000; `detectClashes` on the uncollapsed sets takes < 100 ms); an unrelated claim afterwards
  1,736 ms → 0.2 ms.
- Typical room (5 machines × 3 lanes, 40 files, 20 symbol changes, 40 uses each): a lane update recomputes in
  0.26 ms (median), 0.4 ms (max).
- Hostile rooms at the caps: 17 lanes of 10 files × 1,000 interleaved hunks plus 100 claims (9.7 MB): 31 ms per
  update; 23 lanes of 10,000 identical added files plus 100 wildcard claims with no literal part (9.7 MB, 500
  clashes): 107 ms per update; 200 lanes that all break each other's calls (500 clashes): 36 ms per update.
  `room_state` at the byte cap: 9.9 MB, 19 ms to serialize.
- Globs: the auditor's 45-character glob 440 ms → < 1 ms; the 18-segment policy rule 55 s → < 1 ms; 200 wildcard
  globs × 10,000 paths 0.1–0.6 µs per match.
- AV-3: one machine's 50 big lanes +82 MB heap / 69 MB `room_state` → +9 MB / 2.9 MB.
- AV-4: one message's clashes 20,000 → 20 (per-pair cap); D1 writes are at most 100 clashes a minute per room.

## Consequences

- The free plan's 10 ms CPU is met by a typical room's recompute, not by a hostile room at the caps (up to about
  110 ms per message here, slower on Workers). Plan the team-sync launch on Workers Paid, or measure in workerd
  first. The account-wide D1 and DO write quotas of the free plan can still be used up by ordinary-looking traffic
  at the rate limits (a few rows per message); only a paid plan or per-org quotas remove that.
- A member can still slow their own team's room within the caps, and four members together can fill its 200 lanes.
  Removing a member drops their lanes and claims at the next re-check of one of their sockets (within a minute
  while one is open); with none open, the lanes leave after 14 quiet days. A "reset room" action for owners needs
  an API route (not built here).
- A legitimate member with more than 50 lanes, 25 claims or 2.5 MB across their machines is refused past it (the
  hello of an extra machine, or the extra lane). A trimmed change set finds fewer clashes (symbol-level rules lose
  the dropped detail; R4 may over-report on collapsed hunks); the sender's daemon gets the warning, but daemons
  before this change log it as a message they can't parse.
- Re-checks beyond 20 per message lag: a revoked socket in a room with many due sockets may receive a few more
  deltas before its turn. Up to two failed re-checks in a row keep a socket (fail open), the third closes it.
- Clash history and the audit log are coalesced per minute: a clash that flaps inside a minute is not recorded,
  and history appears up to a minute late after the first change.
- Incremental recompute plus the room-wide clash cap can differ from a full recompute only when the cap is hit (a
  clash dropped for the cap returns when its lanes next change).
- Re-check if Cloudflare documents a limit for sent WebSocket messages below 30 MB, or the DO memory limit changes.
