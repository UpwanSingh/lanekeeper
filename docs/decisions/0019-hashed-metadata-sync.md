# 0019 — Hashed-metadata sync

- Status: accepted
- Date: 2026-11-27
- Milestone: follow-up to M13 (ADR 0014 deferred it; PLAN.md §17, §29)

## Context

PLAN.md §17: with `sync.hashedSymbols: true`, "symbolIds and paths are HMAC-SHA256 with an org secret held only by
clients (dashboard shows hashes unless the viewer's browser has the org key)". Until now the setting failed closed:
team sync stayed off rather than send plain names (ADR 0011, 0014). No external API is involved. HMAC is RFC 2104,
checked against RFC 4231 test case 2 and against Node's `crypto.createHmac` on random inputs.

## Decision

- **What is hashed** (`packages/protocol/src/hashed.ts`, pure TypeScript). Each path segment and each part of a
  qualified name becomes `~` + the first 16 hex characters of HMAC-SHA256 under the team key. That covers:
  - file paths (old and new), symbol ids and rename targets;
  - reference targets, call keywords and the parameter names in arities;
  - migration directories and tables;
  - dependency names and versions (a version can name a private package);
  - env-var names and the example-value hash (unkeyed, it could be checked against guesses);
  - literal route segments;
  - lane labels, branches and base refs;
  - claim targets and claim intents.

  Kept as they are: structure, content hashes, line numbers, arity counts, ecosystems, HTTP methods, route
  parameters and wildcards, a private member's leading `#`, and commit ids. The rules read these, so they work
  unchanged on hashed data. Session intents aren't sent at all in hashed mode, even with `sync.shareIntents`. The
  segments `packages`, `apps`, `services` and `libs` stay plain wherever they appear, in paths and globs alike. The
  rules scope routes by workspace package, and the room runs them on hashed paths; without this, the room would
  report false R9 clashes across services, and a glob like `**/packages/auth/**` would not match paths.
- **Segment-wise, not whole-string.** Hashing whole paths would lose `dirname()` (R7 migrations, R9 env scope) and
  claim-glob matching. Segment tokens keep both, at the cost of revealing directory shape and depth.
- **The key** is `.lanekeeper/sync.key`: 32 random bytes as hex, created by `lk sync key` and committed. Everyone
  with the repository has it and the server never does, which matches "held only by clients". A per-org key that
  the server distributes would put it on the server. Shipping it out of band (a secret manager) is possible later
  without a format change. `lk sync key` also turns on `sync.hashedSymbols`.
- **Reading back.** Each machine's hasher remembers every value it hashed, so the daemon turns other machines'
  state back into names it knows.
  - A clash needs both sides to mention the same name. So when every local name is learned (change sets, claims,
    base refs), the remote side of any clash reads in plain names. Names only another machine has stay hashed,
    such as a teammate's lane label.
  - A pending edit's new names are learned *before* remote state is unhashed. Otherwise `checkEdit` would miss a
    first call to a function another machine changed (a regression test covers it).
  - Unhashing is cached per remote item (lane, change set, claim). It is redone only when a newly learned name
    occurs in that item. When it is, the engine's generation moves on, so cached "before" clashes are recomputed
    rather than compared against ids that just changed.
- **Detection runs on plain names locally and on hashes in the room.** The engine's rule inputs, the hook text and
  `lk status` stay readable. The room's clashes, and so the dashboard and Slack, show hashes.
- **Lanes are compared only with lanes synced the same way.** Names hashed with different keys, or hashed against
  plain, never compare equal. Each synced lane therefore carries `keyFingerprint` (an HMAC of a fixed label, 16
  hex).
  - The room groups lanes by fingerprint ("plain" when absent) and detects clashes within each group. Each daemon
    mirrors only lanes in its own group.
  - Each daemon counts the other machines' active or idle lanes it can't compare, and `lk sync status` says so and
    what to fix.
  - Nobody is refused or evicted. An earlier version refused mismatched machines and evicted their lanes. The
    review showed that one machine switching keys before the key was committed could then lock the whole team out,
    and drop teammates' exclusive claims from the room.
  - When a machine syncs a lane a different way than before, the room empties that lane's stored change set and
    removes its claims and the clashes built on them. Plain names don't outlive a switch to hashing, even if the
    first hashed change set is too large to send. Claims made before the switch stay on their machine, unarbitrated,
    until they expire.
  - Exclusive claims are arbitrated within a group too. Only wildcard-only globs (`**`) would overlap across keys,
    and the refused machine couldn't see the lane that holds the claim.
  - Fingerprints live on lanes, which are already persisted, so no storage migration is needed on either host.
- **Settings take effect without a restart.** The daemon re-reads the `sync` settings and the key every 30 s
  (`teamSyncMode`) and starts team sync again when they change. A teammate who pulls the key joins the hashed group
  within a minute. A config file that doesn't parse leaves sync as it is. A failed restart is logged and local
  warnings carry on (fail open). Stopping sync clears other machines' lanes, change sets and claims from the engine.
- **Hashing is sticky per clone.** The working tree's settings follow the checked-out branch, and a branch from
  before hashing would otherwise switch a machine back to plain names within 30 s. Once a clone has synced hashed,
  its sync link records the fingerprint. From then on, a checkout without hashing turns sync off rather than send
  plain names. `lk sync plain` clears the record, and `lk sync on` keeps it when re-linking.
- **The outbox is cleared on a mode change.** The daemon records the mode (`plain` or the fingerprint) in its
  store. Messages queued under another mode are dropped, never sent: otherwise plain names queued offline could
  leave after hashing was turned on. The client's reconnect backoff now resets when the room sends its state, not
  when the socket opens.
- **Claims.** A glob with a wildcard inside a segment (`src/auth*`, `**/*.ts`) can't be hashed segment-wise. Such
  claims stay on this machine: the room doesn't arbitrate them, and other machines don't see them, so edits there
  from other machines don't raise R5. The claim granted locally keeps its plain target and intent. A refusal names
  the holder in names this machine knows.

## Deviations from PLAN.md

- PLAN.md §18 puts `hashed_mode` and `org_key_fingerprint` on `orgs` in D1. Here, grouping is per room
  (repository), from the lanes themselves. One org can have hashed and plain repositories, and nothing is stored
  server-side beyond what lanes already carry.
- The dashboard doesn't decode hashes in the browser. That needs a dictionary of names, which only a checkout has.
  It shows hashes, as PLAN.md allows.

## Consequences

- **Visible to the server in hashed mode:**
  - directory shape and depth, and the four workspace-root names;
  - which names are equal (the same token means the same name);
  - content hashes, line numbers, arity counts and commit ids;
  - owners, agent kinds and timing;
  - the repository's display name, sent by `lk sync on`.

  Not visible: any other name, path segment, label, branch, base ref, version or intent. Tokens are keyed, so
  guessing names doesn't work without the key, but anyone with repository access has the key.
- **Cost** (measured, Node 26, M-series): hashing a 5,000-reference change set takes 42 ms the first time and 12 ms
  once its names are memoised. `checkEdit` learns only the entries its edit adds. Unhashing is cached per item.
  Only an item containing a newly learned name is redone, at about 14 ms per 5,000 references.
- Teammates' lane labels show as `~…` tokens in `lk status` unless this machine also knows the name.
- A clash id can still change when a newly learned name decodes more of a remote symbol id; acknowledging or
  suppressing that clash then has to be done again.
- Known gap: a path segment containing `#` or `%` decodes to an unescaped symbol id on the receiving machine, so
  R1/R2 there can miss it (the room still compares hashes correctly).
- Unverified: the dashboard, Slack and history views were not reviewed with hashed data beyond the room state
  test.
