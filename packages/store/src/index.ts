import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ParseCache, ParsedFile } from "@lanekeeper/analysis";
import {
  type AgentKind,
  type Claim,
  type Clash,
  type ClashState,
  canonicalJson,
  claimTargetText,
  type LaneStatus,
  sha256Hex,
} from "@lanekeeper/protocol";
import { type Db, openDb } from "./db.ts";

export { type Db, openDb } from "./db.ts";

/** Schema migrations, applied in order; the index + 1 is the schema version. */
const MIGRATIONS = [
  `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
   CREATE TABLE lanes (id TEXT PRIMARY KEY, worktree_path TEXT, label TEXT, branch TEXT, base_ref TEXT,
     base_commit TEXT, head_commit TEXT, status TEXT, last_activity_at TEXT, machine_id TEXT);
   CREATE TABLE sessions (id TEXT PRIMARY KEY, lane_id TEXT, kind TEXT, intent TEXT, started_at TEXT, last_seen_at TEXT);
   CREATE TABLE parse_cache (path TEXT, content_hash TEXT, lang TEXT, json TEXT, PRIMARY KEY (path, content_hash));
   CREATE TABLE change_sets (lane_id TEXT PRIMARY KEY, fingerprint TEXT, base_commit TEXT, json TEXT, computed_at TEXT);
   CREATE TABLE claims (id TEXT PRIMARY KEY, lane_id TEXT, session_id TEXT, target_type TEXT, target TEXT, intent TEXT,
     mode TEXT, created_at TEXT, expires_at TEXT);
   CREATE TABLE clashes (id TEXT PRIMARY KEY, rule TEXT, severity TEXT, confidence REAL, lane_a TEXT, lane_b TEXT,
     json TEXT, state TEXT, first_seen_at TEXT, last_seen_at TEXT);
   CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, type TEXT, lane_id TEXT, session_id TEXT,
     json TEXT, prev_hash TEXT, hash TEXT);
   CREATE TABLE usage (session_id TEXT, model TEXT, input_tokens INT, output_tokens INT, cache_read INT,
     cache_write INT, cost_usd REAL, at TEXT);
   CREATE TABLE sync_outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, json TEXT, created_at TEXT);
   CREATE INDEX claims_expiry ON claims (expires_at);
   CREATE INDEX sessions_lane ON sessions (lane_id);`,
  // v2: where transcript parsing left off per path, so repeated Stop/SessionEnd hooks (incl. --resume with a
  // new session id writing to the same transcript) never double-count usage.
  "CREATE TABLE transcript_cursor (path TEXT PRIMARY KEY, offset INTEGER NOT NULL);",
  // v3: parse results and change sets now carry shape members and `additive` (R6 precision); drop the cached ones
  // so they are computed again rather than read without it.
  "DELETE FROM parse_cache; DELETE FROM change_sets;",
  // v4: budget checks sum spend per session on every edit; keep that an index walk, not a table scan.
  "CREATE INDEX usage_session ON usage (session_id, at);",
];

export interface LaneRecord {
  id: string;
  worktreePath: string;
  label: string;
  branch: string | null;
  baseRef: string;
  baseCommit: string;
  headCommit: string | null;
  status: LaneStatus;
  lastActivityAt: string;
  machineId: string;
}

export interface SessionRecord {
  id: string;
  laneId: string;
  kind: AgentKind;
  startedAt: string;
  lastSeenAt: string;
  intent?: string;
}

export interface AuditEvent {
  seq: number;
  at: string;
  type: string;
  laneId: string | null;
  sessionId: string | null;
  data: unknown;
  prevHash: string;
  hash: string;
}

export interface UsageRecord {
  sessionId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
  at: string;
}

const GENESIS = "0".repeat(64);

/** Hash of one audit event: sha256(prev_hash + canonical_json(event)). */
export function eventHash(
  prevHash: string,
  e: { at: string; type: string; laneId: string | null; sessionId: string | null; data: unknown },
): string {
  return sha256Hex(
    prevHash +
      canonicalJson({ at: e.at, type: e.type, laneId: e.laneId, sessionId: e.sessionId, data: e.data }),
  );
}

/** Repository state shared by every worktree (`<git-common-dir>/lanekeeper/state.db`). */
export class Store {
  readonly dir: string;
  private readonly db: Db;

  private constructor(dir: string, db: Db) {
    this.dir = dir;
    this.db = db;
  }

  /** Opens (creating if needed) `dir/state.db`; `dir` is created user-only (0700). */
  static open(dir: string): Store {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const db = openDb(join(dir, "state.db"));
    db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=2000; PRAGMA synchronous=NORMAL;");
    const store = new Store(dir, db);
    store.migrate();
    return store;
  }

  private migrate(): void {
    this.db.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");
    const current = this.schemaVersion();
    for (let v = current; v < MIGRATIONS.length; v++) {
      this.db.transaction(() => {
        this.db.exec(MIGRATIONS[v]!);
        this.db.run("DELETE FROM schema_version");
        this.db.run("INSERT INTO schema_version (version) VALUES (?)", [v + 1]);
      });
    }
  }

  schemaVersion(): number {
    return this.db.get<{ version: number }>("SELECT version FROM schema_version")?.version ?? 0;
  }

  private closed = false;

  /** Closes the database; closing again does nothing. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  /** Direct SQL, for maintenance tools and tests. */
  rawExec(sql: string): void {
    this.db.exec(sql);
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn);
  }

  getMeta(key: string): string | null {
    return this.db.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", [key])?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db.run(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [key, value],
    );
  }

  // ---- lanes & sessions

  upsertLane(l: LaneRecord): void {
    this.db.run(
      `INSERT INTO lanes (id, worktree_path, label, branch, base_ref, base_commit, head_commit, status, last_activity_at, machine_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET worktree_path = excluded.worktree_path, label = excluded.label, branch = excluded.branch,
         base_ref = excluded.base_ref, base_commit = excluded.base_commit, head_commit = excluded.head_commit,
         status = excluded.status, last_activity_at = excluded.last_activity_at, machine_id = excluded.machine_id`,
      [
        l.id,
        l.worktreePath,
        l.label,
        l.branch,
        l.baseRef,
        l.baseCommit,
        l.headCommit,
        l.status,
        l.lastActivityAt,
        l.machineId,
      ],
    );
  }

  listLanes(): LaneRecord[] {
    return this.db.all<Record<string, string | null>>("SELECT * FROM lanes ORDER BY id").map((r) => ({
      id: r.id!,
      worktreePath: r.worktree_path!,
      label: r.label!,
      branch: r.branch ?? null,
      baseRef: r.base_ref!,
      baseCommit: r.base_commit!,
      headCommit: r.head_commit ?? null,
      status: r.status as LaneStatus,
      lastActivityAt: r.last_activity_at!,
      machineId: r.machine_id!,
    }));
  }

  removeLane(id: string): void {
    this.db.transaction(() => {
      this.db.run("DELETE FROM lanes WHERE id = ?", [id]);
      this.db.run("DELETE FROM change_sets WHERE lane_id = ?", [id]);
    });
  }

  upsertSession(s: SessionRecord): void {
    this.db.run(
      `INSERT INTO sessions (id, lane_id, kind, intent, started_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET lane_id = excluded.lane_id, kind = excluded.kind,
         intent = COALESCE(excluded.intent, sessions.intent), last_seen_at = excluded.last_seen_at`,
      [s.id, s.laneId, s.kind, s.intent ?? null, s.startedAt, s.lastSeenAt],
    );
  }

  /** Records a session's latest intent without touching its kind or start time (creates it if unknown). */
  setSessionIntent(id: string, laneId: string, intent: string, now: string, kind: AgentKind = "other"): void {
    this.db.run(
      `INSERT INTO sessions (id, lane_id, kind, intent, started_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET intent = excluded.intent, last_seen_at = excluded.last_seen_at,
         kind = CASE WHEN sessions.kind = 'other' THEN excluded.kind ELSE sessions.kind END`,
      [id, laneId, kind, intent, now, now],
    );
  }

  removeSession(id: string): void {
    this.db.run("DELETE FROM sessions WHERE id = ?", [id]);
  }

  listSessions(laneId?: string): SessionRecord[] {
    const rows = laneId
      ? this.db.all<Record<string, string | null>>(
          "SELECT * FROM sessions WHERE lane_id = ? ORDER BY started_at",
          [laneId],
        )
      : this.db.all<Record<string, string | null>>("SELECT * FROM sessions ORDER BY started_at");
    return rows.map((r) => {
      const s: SessionRecord = {
        id: r.id!,
        laneId: r.lane_id!,
        kind: r.kind as AgentKind,
        startedAt: r.started_at!,
        lastSeenAt: r.last_seen_at!,
      };
      if (r.intent) s.intent = r.intent;
      return s;
    });
  }

  getSession(id: string): SessionRecord | null {
    return this.listSessions().find((s) => s.id === id) ?? null;
  }

  // ---- caches

  /** Parse cache backed by SQLite, so a daemon restart doesn't re-parse the repository. */
  parseCache(): ParseCache {
    return {
      get: (path, key) => {
        const row = this.db.get<{ json: string }>(
          "SELECT json FROM parse_cache WHERE path = ? AND content_hash = ?",
          [path, key],
        );
        return row ? (JSON.parse(row.json) as ParsedFile) : undefined;
      },
      set: (path, key, parsed) => {
        this.db.run(
          "INSERT OR REPLACE INTO parse_cache (path, content_hash, lang, json) VALUES (?, ?, ?, ?)",
          [path, key, parsed.lang, JSON.stringify(parsed)],
        );
      },
    };
  }

  /**
   * Keeps the parse cache at most `maxRows` entries, dropping the oldest written first. Every pending edit and
   * every snapshot adds a row nothing else removes; a dropped entry only costs a re-parse. Returns how many went.
   */
  pruneParseCache(maxRows: number): number {
    const n = this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM parse_cache")?.n ?? 0;
    if (n <= maxRows) return 0;
    return this.db.run(
      "DELETE FROM parse_cache WHERE rowid IN (SELECT rowid FROM parse_cache ORDER BY rowid LIMIT ?)",
      [n - maxRows],
    ).changes;
  }

  // ---- claims

  putClaim(c: Claim): void {
    this.db.run(
      "INSERT OR REPLACE INTO claims (id, lane_id, session_id, target_type, target, intent, mode, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        c.id,
        c.laneId,
        c.sessionId ?? null,
        c.target.type,
        claimTargetText(c.target),
        c.intent,
        c.mode,
        c.createdAt,
        c.expiresAt,
      ],
    );
  }

  /** Claims not yet expired at `now` (ISO time). */
  listClaims(now: string): Claim[] {
    return this.db
      .all<Record<string, string | null>>("SELECT * FROM claims WHERE expires_at > ? ORDER BY created_at", [
        now,
      ])
      .map((r) => {
        const c: Claim = {
          id: r.id!,
          laneId: r.lane_id!,
          target:
            r.target_type === "symbol"
              ? { type: "symbol", symbolId: r.target! }
              : { type: "path", glob: r.target! },
          intent: r.intent!,
          mode: r.mode as Claim["mode"],
          createdAt: r.created_at!,
          expiresAt: r.expires_at!,
        };
        if (r.session_id) c.sessionId = r.session_id;
        return c;
      });
  }

  releaseClaims(which: { id: string } | { laneId: string } | { sessionId: string }): number {
    if ("id" in which) return this.db.run("DELETE FROM claims WHERE id = ?", [which.id]).changes;
    if ("laneId" in which) return this.db.run("DELETE FROM claims WHERE lane_id = ?", [which.laneId]).changes;
    return this.db.run("DELETE FROM claims WHERE session_id = ?", [which.sessionId]).changes;
  }

  // ---- clashes

  /**
   * Replaces the stored clash set. States (acknowledged, suppressed) are carried over by the rules engine
   * (`detectClashes(..., { previous })`), which also lapses acknowledgements when a clash changes.
   */
  replaceClashes(clashes: readonly Clash[]): void {
    this.db.transaction(() => {
      this.db.run("DELETE FROM clashes");
      for (const c of clashes) {
        this.db.run(
          "INSERT INTO clashes (id, rule, severity, confidence, lane_a, lane_b, json, state, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [
            c.id,
            c.rule,
            c.severity,
            c.confidence,
            c.lanes[0],
            c.lanes[1],
            JSON.stringify(c),
            c.state,
            c.firstSeenAt,
            c.lastSeenAt,
          ],
        );
      }
    });
  }

  listClashes(): Clash[] {
    return this.db
      .all<{ json: string; state: ClashState }>("SELECT json, state FROM clashes ORDER BY id")
      .map((r) => ({ ...(JSON.parse(r.json) as Clash), state: r.state }));
  }

  getClash(id: string): Clash | null {
    const r = this.db.get<{ json: string; state: ClashState }>(
      "SELECT json, state FROM clashes WHERE id = ?",
      [id],
    );
    return r ? { ...(JSON.parse(r.json) as Clash), state: r.state } : null;
  }

  setClashState(id: string, state: ClashState): boolean {
    return this.db.run("UPDATE clashes SET state = ? WHERE id = ?", [state, id]).changes > 0;
  }

  // ---- audit chain

  appendEvent(e: {
    type: string;
    laneId?: string | null;
    sessionId?: string | null;
    data: unknown;
    at?: string;
  }): AuditEvent {
    return this.db.transaction(() => {
      const prevHash =
        this.db.get<{ hash: string }>("SELECT hash FROM events ORDER BY seq DESC LIMIT 1")?.hash ?? GENESIS;
      const event = {
        at: e.at ?? new Date().toISOString(),
        type: e.type,
        laneId: e.laneId ?? null,
        sessionId: e.sessionId ?? null,
        data: e.data,
      };
      const hash = eventHash(prevHash, event);
      this.db.run(
        "INSERT INTO events (at, type, lane_id, session_id, json, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [event.at, event.type, event.laneId, event.sessionId, canonicalJson(event.data), prevHash, hash],
      );
      const seq = this.db.get<{ seq: number }>("SELECT last_insert_rowid() AS seq")!.seq;
      return { seq, ...event, prevHash, hash };
    });
  }

  listEvents(opts: { afterSeq?: number; limit?: number } = {}): AuditEvent[] {
    return this.db
      .all<Record<string, string | number | null>>(
        "SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?",
        [opts.afterSeq ?? 0, opts.limit ?? 1_000_000],
      )
      .map((r) => ({
        seq: Number(r.seq),
        at: String(r.at),
        type: String(r.type),
        laneId: r.lane_id === null ? null : String(r.lane_id),
        sessionId: r.session_id === null ? null : String(r.session_id),
        data: JSON.parse(String(r.json)) as unknown,
        prevHash: String(r.prev_hash),
        hash: String(r.hash),
      }));
  }

  /** Recomputes the chain; reports the first event whose link or hash doesn't match. */
  verifyEvents(): { ok: true; count: number } | { ok: false; count: number; brokenAt: number } {
    const events = this.listEvents();
    let prev = GENESIS;
    for (const e of events) {
      if (e.prevHash !== prev || eventHash(prev, e) !== e.hash)
        return { ok: false, count: events.length, brokenAt: e.seq };
      prev = e.hash;
    }
    return { ok: true, count: events.length };
  }

  // ---- usage & sync outbox

  addUsage(u: UsageRecord): void {
    this.db.run(
      "INSERT INTO usage (session_id, model, input_tokens, output_tokens, cache_read, cache_write, cost_usd, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [u.sessionId, u.model, u.inputTokens, u.outputTokens, u.cacheRead, u.cacheWrite, u.costUsd, u.at],
    );
  }

  listUsage(): UsageRecord[] {
    return this.db.all<Record<string, string | number>>("SELECT * FROM usage ORDER BY at").map((r) => ({
      sessionId: String(r.session_id),
      model: String(r.model),
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      cacheRead: Number(r.cache_read),
      cacheWrite: Number(r.cache_write),
      costUsd: Number(r.cost_usd),
      at: String(r.at),
    }));
  }

  /** Spend in USD per session: all of it, and the part recorded at or after `since` (an ISO time or day). */
  spendBySession(since: string): { sessionId: string; total: number; since: number }[] {
    return this.db
      .all<{ session_id: string; total: number; since: number }>(
        "SELECT session_id, SUM(cost_usd) AS total, SUM(CASE WHEN at >= ? THEN cost_usd ELSE 0 END) AS since FROM usage GROUP BY session_id",
        [since],
      )
      .map((r) => ({ sessionId: String(r.session_id), total: Number(r.total), since: Number(r.since) }));
  }

  /** How far transcript parsing has consumed `path` (0 when new). */
  transcriptOffset(path: string): number {
    return (
      this.db.get<{ offset: number }>("SELECT offset FROM transcript_cursor WHERE path = ?", [path])
        ?.offset ?? 0
    );
  }

  setTranscriptOffset(path: string, offset: number): void {
    this.db.run(
      `INSERT INTO transcript_cursor (path, offset) VALUES (?, ?)
       ON CONFLICT (path) DO UPDATE SET offset = excluded.offset`,
      [path, offset],
    );
  }

  /** Queues a message for the team room; returns its sequence number. */
  pushOutbox(message: unknown): number {
    return this.db.transaction(() => {
      this.db.run("INSERT INTO sync_outbox (json, created_at) VALUES (?, ?)", [
        JSON.stringify(message),
        new Date().toISOString(),
      ]);
      return Number(this.db.get<{ seq: number }>("SELECT last_insert_rowid() AS seq")?.seq);
    });
  }

  /** Drops queued lane updates for one lane (a newer one replaces them). */
  dropQueuedLaneUpdates(laneId: string): void {
    this.db.run(
      "DELETE FROM sync_outbox WHERE json_extract(json, '$.type') = 'lane_update' AND json_extract(json, '$.lane.id') = ?",
      [laneId],
    );
  }

  outboxSize(): number {
    return Number(this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sync_outbox")?.n ?? 0);
  }

  /** Removes one queued message (the room refused it). */
  dropOutbox(seq: number): void {
    this.db.run("DELETE FROM sync_outbox WHERE seq = ?", [seq]);
  }

  peekOutbox(limit: number, afterSeq = 0): { seq: number; message: unknown }[] {
    return this.db
      .all<{ seq: number; json: string }>(
        "SELECT seq, json FROM sync_outbox WHERE seq > ? ORDER BY seq LIMIT ?",
        [afterSeq, limit],
      )
      .map((r) => ({ seq: Number(r.seq), message: JSON.parse(r.json) as unknown }));
  }

  ackOutbox(uptoSeq: number): void {
    this.db.run("DELETE FROM sync_outbox WHERE seq <= ?", [uptoSeq]);
  }

  /** Drops everything queued (messages written for another sync key must never be sent). */
  clearOutbox(): void {
    this.db.run("DELETE FROM sync_outbox");
  }
}
