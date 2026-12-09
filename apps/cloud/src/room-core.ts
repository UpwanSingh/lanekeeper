// The repository room's host-neutral half: @lanekeeper/room plus its storage, socket protocol, access re-checks,
// clash history and Slack alerts. The Cloudflare host (room-do.ts: a Durable Object with hibernatable WebSockets)
// and the self-hosted Node host (apps/server) supply storage, sockets and an alarm; everything else is shared.
// Identity comes only from the X-LK-* headers the API sets after authenticating the caller. Every change is written
// to storage, one row per lane, change set, claim and clash, before anyone hears about it.
import {
  type Clash,
  ClientMessageSchema,
  DEFAULT_CONFIG,
  MAX_SYNC_MESSAGE_BYTES,
  RepoSurfaceSchema,
  type ServerMessage,
} from "@lanekeeper/protocol";
import { Room, type RoomCrossRepo, type RoomOutput, type RoomSnapshot } from "@lanekeeper/room";
import { rulesConfigFrom } from "@lanekeeper/rules";
import { appendAuditMany, auditFromEnv } from "./audit.ts";
import type { AppEnv } from "./auth.ts";
import { type Plan, planAllows } from "./billing/state.ts";
import { d1 } from "./db.ts";
import { reportError } from "./errors.ts";
import { orgPlan } from "./plans.ts";
import { tokenBucket } from "./ratelimit.ts";
import { clashMessage, notify } from "./slack.ts";
import { markActiveDev, recordClashes } from "./store.ts";
import { repoConsumers } from "./surfaces.ts";

/** Per-socket identity (on Cloudflare it survives hibernation, so it stays small: ≤ 16 KiB). */
export interface Attachment {
  userId: string;
  login: string;
  repoId: string;
  orgId: string;
  /** API token behind the socket (null for a dashboard session); re-checked while the socket lives. */
  tokenId: string | null;
  /** SHA-256 of the dashboard session behind the socket (null for a token); re-checked the same way. */
  sessionHash?: string | null;
  checkedAt: number;
  /** Set by the socket's hello; a socket speaks for one machine. */
  machineId: string | null;
  /** The socket has had the full room state (hello or watch); it gets deltas from then on. */
  stateSent?: boolean;
  /** Re-checks in a row that could not reach the database. */
  failures?: number;
}

/** The room's own SQL storage (Durable Object SQLite, or one SQLite file per room on the self-host). */
export interface RoomSql {
  /** Runs one statement and returns its rows (none for writes). */
  exec(query: string, ...params: (string | number | null)[]): Record<string, unknown>[];
  transaction(fn: () => void): void;
}

/** One connected socket, as the host exposes it. */
export interface RoomSocket {
  send(text: string): void;
  close(code: number, reason: string): void;
  /** False once either side began closing it (a socket the room closed may still be listed and have messages). */
  isOpen(): boolean;
  attachment(): Attachment;
  attach(att: Attachment): void;
}

export interface RoomHost {
  sql: RoomSql;
  env: AppEnv;
  /** Every open socket in this room. */
  sockets(): Iterable<RoomSocket>;
  /** Calls `alarm()` at this time (epoch ms); null cancels. */
  setAlarm(at: number | null): Promise<void> | void;
}

export interface RoomSummary {
  lanes: number;
  agents: number;
  openHigh: number;
  openWarn: number;
}

/** Rooms use the default rules: a repository's own config file lives on its developers' machines. */
const RULES = rulesConfigFrom(DEFAULT_CONFIG);
/** How often a socket's token and membership are re-checked (revocation reaches live sockets within this). */
const RECHECK_MS = 60_000;
/** How long a room keeps other repositories' consumers before loading them again (ADR 0037). */
const CONSUMERS_TTL_MS = 10 * 60_000;
/** After a failed load, how long until the room tries again (it keeps the last value meanwhile). */
const RETRY_AFTER_MS = 60_000;
/**
 * Due sockets re-checked per message or alarm, oldest check first (one database query each, plus the org's plan
 * once per window): bounded, so a room with many sockets stays within a request's subrequest budget. The rest are
 * checked by the next messages; until then they keep receiving, as they did before their check fell due.
 */
const RECHECKS_PER_EVENT = 20;
/**
 * A socket whose re-check fails this many times in a row (the database unreachable) is closed: it reconnects
 * through the API, which checks access afresh. One failure keeps it (the room fails open for availability); a
 * revoked user can't ride out an outage for longer than a few windows.
 */
const MAX_RECHECK_FAILURES = 3;
/** Sockets one room and one user may hold (each costs a re-check and a copy of every broadcast). */
export const MAX_SOCKETS = 200;
export const MAX_SOCKETS_PER_USER = 20;
/** Largest text the room sends; past it the socket is closed (it reconnects and resyncs) instead of left behind. */
const MAX_SEND_BYTES = 30_000_000;
/** Clash history and audit rows written per flush, and how often a flush may run (ADR 0025). */
const CLASH_LOG_BATCH = 100;
const CLASH_LOG_FLUSH_MS = 60_000;
/** Pending clash records kept when the database stays unreachable; the oldest go first. */
const CLASH_LOG_MAX = 5_000;
/** Slack alerts one message or alarm may send (each costs database queries and a request). */
const ALERTS_PER_EVENT = 5;

const TABLES = [
  "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS lanes (id TEXT PRIMARY KEY, json TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS change_sets (lane_id TEXT PRIMARY KEY, json TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS claims (id TEXT PRIMARY KEY, lane_id TEXT NOT NULL, json TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS clashes (id TEXT PRIMARY KEY, json TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS machines (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, seen TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS claim_results (id TEXT PRIMARY KEY, json TEXT NOT NULL, at INTEGER NOT NULL)",
  // Clash changes not yet in the clash history and audit log, one row per clash (later changes replace earlier).
  `CREATE TABLE IF NOT EXISTS clash_log (id TEXT PRIMARY KEY, json TEXT, opened INTEGER NOT NULL,
     resolved_at TEXT, at INTEGER NOT NULL)`,
];

/**
 * Messages one socket may send: 200 at once, then 20 a second. A daemon sends one per edit, claim or ping, far
 * below it; a client past it gets `rate_limited` (the sync client waits, then resends only the refused messages) instead of making
 * the room apply, persist and broadcast every message. Keyed by user and machine, so one token's many sockets
 * share a budget until each says hello; each user also has a budget across all their machines, so made-up machine
 * ids don't multiply it, and a budget of bytes, since a message can be 1.5 MB.
 */
const MESSAGE_BURST = 200;
const MESSAGES_PER_SEC = 20;
const USER_MESSAGE_BURST = 400;
const USER_MESSAGES_PER_SEC = 50;
const USER_BYTES_BURST = 8_000_000;
const USER_BYTES_PER_SEC = 1_000_000;

/** A token bucket of bytes per key (bounded number of keys, like ratelimit.ts's). */
function byteBudget(capacity: number, perSec: number) {
  const buckets = new Map<string, { bytes: number; at: number }>();
  return {
    /** Spends `n` bytes for `key`; false when the bucket hasn't got them. */
    spend(key: string, n: number, now = Date.now()): boolean {
      let b = buckets.get(key);
      if (!b) {
        if (buckets.size >= 10_000) buckets.delete(buckets.keys().next().value!);
        b = { bytes: capacity, at: now };
        buckets.set(key, b);
      }
      b.bytes = Math.min(capacity, b.bytes + ((now - b.at) / 1000) * perSec);
      b.at = now;
      if (b.bytes < n) return false;
      b.bytes -= n;
      return true;
    },
  };
}

export class RoomCore {
  private room: Room;
  private readonly host: RoomHost;
  private readonly messageLimit = tokenBucket(MESSAGE_BURST, MESSAGES_PER_SEC);
  private readonly userLimit = tokenBucket(USER_MESSAGE_BURST, USER_MESSAGES_PER_SEC);
  private readonly userBytes = byteBudget(USER_BYTES_BURST, USER_BYTES_PER_SEC);
  /** The org's plan as last checked (one org per room), reused for every socket within a re-check window. */
  private plan: { orgId: string; at: number; plan: Plan } | null = null;
  /**
   * This repository's surface and the org's consumers of it (ADR 0037), loaded on demand and kept for
   * CONSUMERS_TTL_MS; `value` is null when the repository hasn't uploaded a surface.
   */
  private crossRepoCache: { at: number; value: RoomCrossRepo | null } | null = null;
  /** When clash records last went to the database (0: never in this instance). */
  private flushedAt = 0;
  /** Orders clash_log writes, so a flush deletes only rows no later change replaced. */
  private logSeq = 0;

  constructor(host: RoomHost) {
    this.host = host;
    for (const t of TABLES) host.sql.exec(t);
    const columns = host.sql.exec("PRAGMA table_info(machines)").map((c) => String(c.name));
    if (!columns.includes("last_seen")) host.sql.exec("ALTER TABLE machines ADD COLUMN last_seen TEXT");
    this.room = this.load();
  }

  /** The room as stored. */
  private load(): Room {
    const { sql } = this.host;
    const rows = <T>(q: string) => sql.exec(q) as T[];
    const json = <T>(table: string) =>
      rows<{ json: string }>(`SELECT json FROM ${table}`).map((r) => JSON.parse(r.json) as T);
    const meta = Object.fromEntries(
      rows<{ key: string; value: string }>("SELECT key, value FROM meta").map((r) => [r.key, r.value]),
    );
    const machines = rows<{ id: string; user_id: string; seen: string; last_seen: string | null }>(
      "SELECT id, user_id, seen, last_seen FROM machines",
    );
    const snapshot: RoomSnapshot = {
      version: Number(meta.version ?? 0),
      lanes: json("lanes"),
      changeSets: json("change_sets"),
      claims: json("claims"),
      clashes: json("clashes"),
      seen: Object.fromEntries(machines.map((m) => [m.id, JSON.parse(m.seen) as string[]])),
      machines: Object.fromEntries(machines.map((m) => [m.id, m.user_id])),
      machineSeen: Object.fromEntries(
        machines.filter((m) => m.last_seen).map((m) => [m.id, m.last_seen as string]),
      ),
      claimResults: Object.fromEntries(
        rows<{ id: string; json: string }>("SELECT id, json FROM claim_results").map((r) => [
          r.id,
          JSON.parse(r.json) as ServerMessage,
        ]),
      ),
    };
    return new Room(snapshot);
  }

  /** Writes what a message or alarm changed, in one transaction, with its clash changes queued for history. */
  private persist(
    out: RoomOutput,
    known: Set<string>,
    from?: { machineId: string; messageId: string },
  ): void {
    const { sql } = this.host;
    const put = (q: string, ...params: (string | number | null)[]) => void sql.exec(q, ...params);
    sql.transaction(() => {
      for (const m of out.broadcast) {
        if (m.type !== "delta") continue;
        const d = m.delta;
        for (const l of d.lanes ?? [])
          put("INSERT OR REPLACE INTO lanes (id, json) VALUES (?, ?)", l.id, JSON.stringify(l));
        for (const c of d.changeSets ?? [])
          put(
            "INSERT OR REPLACE INTO change_sets (lane_id, json) VALUES (?, ?)",
            c.laneId,
            JSON.stringify(c),
          );
        for (const c of d.claims ?? [])
          put(
            "INSERT OR REPLACE INTO claims (id, lane_id, json) VALUES (?, ?, ?)",
            c.id,
            c.laneId,
            JSON.stringify(c),
          );
        for (const c of d.clashes ?? []) {
          const json = JSON.stringify(c);
          put("INSERT OR REPLACE INTO clashes (id, json) VALUES (?, ?)", c.id, json);
          // Reopened before the resolve was written: the history never sees it close, so no new open either.
          put(
            `INSERT INTO clash_log (id, json, opened, resolved_at, at) VALUES (?, ?, ?, NULL, ?)
             ON CONFLICT (id) DO UPDATE SET json = excluded.json,
               opened = CASE WHEN clash_log.resolved_at IS NOT NULL AND clash_log.opened = 0 THEN 0
                 ELSE MAX(clash_log.opened, excluded.opened) END,
               resolved_at = NULL, at = excluded.at`,
            c.id,
            json,
            known.has(c.id) ? 0 : 1,
            ++this.logSeq,
          );
        }
        for (const id of d.removedLanes ?? []) {
          put("DELETE FROM lanes WHERE id = ?", id);
          put("DELETE FROM change_sets WHERE lane_id = ?", id);
          put("DELETE FROM claims WHERE lane_id = ?", id);
        }
        for (const id of d.removedClaims ?? []) put("DELETE FROM claims WHERE id = ?", id);
        for (const id of d.resolvedClashes ?? []) {
          put("DELETE FROM clashes WHERE id = ?", id);
          put(
            `INSERT INTO clash_log (id, json, opened, resolved_at, at) VALUES (?, NULL, 0, ?, ?)
             ON CONFLICT (id) DO UPDATE SET resolved_at = excluded.resolved_at, at = excluded.at`,
            id,
            new Date().toISOString(),
            ++this.logSeq,
          );
        }
        put("INSERT OR REPLACE INTO meta (key, value) VALUES ('version', ?)", String(m.version));
      }
      for (const id of out.forgottenMachines ?? []) put("DELETE FROM machines WHERE id = ?", id);
      if (from) {
        const rec = this.room.machineRecord(from.machineId);
        if (rec.userId)
          put(
            "INSERT OR REPLACE INTO machines (id, user_id, seen, last_seen) VALUES (?, ?, ?, ?)",
            from.machineId,
            rec.userId,
            JSON.stringify(rec.seen),
            rec.lastSeen ?? null,
          );
        const result = this.room.claimResult(from.messageId);
        if (result) {
          put(
            "INSERT OR REPLACE INTO claim_results (id, json, at) VALUES (?, ?, ?)",
            from.messageId,
            JSON.stringify(result),
            Date.now(),
          );
          put(
            "DELETE FROM claim_results WHERE id NOT IN (SELECT id FROM claim_results ORDER BY at DESC LIMIT 1000)",
          );
        }
      }
      const pending = Number(sql.exec("SELECT count(*) AS n FROM clash_log")[0]?.n ?? 0);
      if (pending > CLASH_LOG_MAX) {
        console.warn(`room: dropping ${pending - CLASH_LOG_MAX} clash records the history could not take`);
        put(
          "DELETE FROM clash_log WHERE id NOT IN (SELECT id FROM clash_log ORDER BY at DESC LIMIT ?)",
          CLASH_LOG_MAX,
        );
      }
    });
  }

  /**
   * A new socket's identity from the API's X-LK-* headers, or null when the request didn't come through the
   * authenticated room route. Records who this room is (alarms and notifications need it with no one connected).
   */
  accept(headers: Headers): Attachment | null {
    const userId = headers.get("X-LK-User");
    const repoId = headers.get("X-LK-Repo");
    const orgId = headers.get("X-LK-Org");
    if (!userId || !repoId || !orgId || headers.get("Upgrade")?.toLowerCase() !== "websocket") return null;
    for (const [key, value] of [
      ["repo", repoId],
      ["org", orgId],
      ["org_slug", headers.get("X-LK-Org-Slug") ?? ""],
      ["repo_name", headers.get("X-LK-Repo-Name") ?? ""],
    ] as const)
      this.host.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", key, value);
    return {
      userId,
      login: headers.get("X-LK-Login") ?? "",
      repoId,
      orgId,
      tokenId: headers.get("X-LK-Token") || null,
      sessionHash: headers.get("X-LK-Session") || null,
      checkedAt: Date.now(),
      machineId: null,
    };
  }

  /** Why a new socket can't join (the room or its user holds too many), or null when it can. */
  refusal(att: Attachment): string | null {
    let all = 0;
    let mine = 0;
    for (const ws of this.host.sockets()) {
      all++;
      if (ws.attachment().userId === att.userId) mine++;
    }
    if (all >= MAX_SOCKETS) return `this room already has ${MAX_SOCKETS} connections`;
    if (mine >= MAX_SOCKETS_PER_USER)
      return `you already have ${MAX_SOCKETS_PER_USER} connections to this room`;
    return null;
  }

  /** Whether the socket's re-check is due. */
  private due(att: Attachment): boolean {
    return Date.now() - att.checkedAt >= Number(this.host.env.ROOM_RECHECK_MS ?? RECHECK_MS);
  }

  /**
   * Closes the socket when its token was revoked, its session ended, its user left the org, the org enforces SSO
   * and the socket's sign-in didn't come through it (owners exempt, as on the API), or the org's Team plan lapsed.
   * One query for membership, credential and SSO; the plan once per window for the room.
   */
  private async stillAllowed(ws: RoomSocket, att: Attachment): Promise<boolean> {
    if (!this.due(att)) return true;
    const db = d1(this.host.env.DB);
    const now = new Date().toISOString();
    const sso = "LEFT JOIN sso_connections c ON c.org_id = m.org_id";
    const where = "WHERE m.org_id = ? AND m.user_id = ?";
    // Membership is the outer row (none: the user left the org); `cred` is null when the token was revoked or
    // the session ended.
    type Row = { role: string; cred: string | null; sso: string | null; enforced: number | null };
    const row = att.tokenId
      ? await db.first<Row>(
          `SELECT m.role AS role, t.id AS cred, t.sso_org_id AS sso, c.enforced AS enforced FROM memberships m
           LEFT JOIN api_tokens t ON t.id = ? AND t.user_id = m.user_id AND t.revoked_at IS NULL ${sso} ${where}`,
          att.tokenId,
          att.orgId,
          att.userId,
        )
      : att.sessionHash
        ? await db.first<Row>(
            `SELECT m.role AS role, s.id_hash AS cred, s.sso_org_id AS sso, c.enforced AS enforced FROM memberships m
             LEFT JOIN web_sessions s ON s.id_hash = ? AND s.user_id = m.user_id AND s.expires_at > ? ${sso} ${where}`,
            att.sessionHash,
            now,
            att.orgId,
            att.userId,
          )
        : await db.first<Row>(
            `SELECT m.role AS role, m.user_id AS cred, NULL AS sso, c.enforced AS enforced FROM memberships m ${sso} ${where}`,
            att.orgId,
            att.userId,
          );
    if (!row || row.cred === null) {
      ws.close(4001, "access revoked");
      await this.dropRevoked(att, row !== null);
      return false;
    }
    const plan = await this.orgPlan(att.orgId, now);
    // Enforced SSO is Enterprise: after a downgrade, GitHub sign-ins reach the room again (as on the API).
    if (row.enforced && row.role !== "owner" && row.sso !== att.orgId && planAllows(plan, "enterprise")) {
      ws.close(4001, "this organization requires signing in with its SSO");
      return false;
    }
    if (!planAllows(plan, "team")) {
      ws.close(4002, "team sync needs the Team plan");
      return false;
    }
    att.checkedAt = Date.now();
    att.failures = 0;
    ws.attach(att);
    return true;
  }

  /**
   * After a socket was closed for revoked access, takes what it can no longer speak for out of the room: a user
   * who left the org loses every machine here (lanes and claims with them) and their other sockets are closed; a
   * revoked token or ended session loses only the socket's machine (the user's other machines stay). A failure is
   * logged and leaves the lanes to age out (14 days without activity).
   */
  private async dropRevoked(att: Attachment, member: boolean): Promise<void> {
    try {
      if (!member)
        for (const ws of this.host.sockets()) {
          if (ws.attachment().userId !== att.userId) continue;
          try {
            ws.close(4001, "access revoked");
          } catch (err) {
            console.warn(`room: dropping a closed socket: ${String(err)}`);
          }
        }
      const machines = member ? (att.machineId ? [att.machineId] : []) : this.room.machinesOf(att.userId);
      if (!machines.length) return;
      const known = this.clashIds();
      const out = this.room.removeMachines(machines, new Date().toISOString(), RULES);
      this.persist(out, known);
      await this.deliver(out, null);
    } catch (err) {
      console.error(
        `room: could not remove a revoked socket's machines; their lanes age out: ${String(err)}`,
      );
      await reportError(this.host.env, err, { where: "room.drop_revoked" });
      this.room = this.load();
    }
  }

  private async orgPlan(orgId: string, now: string): Promise<Plan> {
    const every = Number(this.host.env.ROOM_RECHECK_MS ?? RECHECK_MS);
    if (this.plan?.orgId === orgId && Date.now() - this.plan.at < every) return this.plan.plan;
    const plan = await orgPlan(this.host.env, d1(this.host.env.DB), orgId, new Date(now));
    this.plan = { orgId, at: Date.now(), plan };
    return plan;
  }

  /** stillAllowed, counting a failed check: past MAX_RECHECK_FAILURES in a row the socket is closed. */
  private async recheck(ws: RoomSocket, att: Attachment): Promise<boolean> {
    try {
      return await this.stillAllowed(ws, att);
    } catch (err) {
      const failures = (att.failures ?? 0) + 1;
      if (failures >= MAX_RECHECK_FAILURES) {
        console.warn(`room: could not re-check a socket ${failures} times, closing it: ${String(err)}`);
        ws.close(1011, "could not check access; reconnect");
        return false;
      }
      console.warn(`room: could not re-check a socket, keeping it until the next check: ${String(err)}`);
      ws.attach({ ...att, failures });
      return true;
    }
  }

  /** Sends one message to a socket; a failure (or a message too large) closes it so the client resyncs. */
  private deliverTo(ws: RoomSocket, text: string): void {
    try {
      if (text.length > MAX_SEND_BYTES) throw new Error(`a ${text.length}-character message is too large`);
      ws.send(text);
    } catch (err) {
      console.warn(`room: could not send to a socket, closing it so it resyncs: ${String(err)}`);
      try {
        ws.close(1011, "could not deliver an update; reconnect");
      } catch (closeErr) {
        console.warn(`room: dropping a closed socket: ${String(closeErr)}`);
      }
    }
  }

  /** Answers a message the host couldn't queue (too many waiting) with `rate_limited`, without applying it. */
  busy(ws: RoomSocket, message: string | ArrayBuffer): void {
    this.deliverTo(
      ws,
      JSON.stringify({
        type: "error",
        code: "rate_limited",
        message: "slow down: too many of your messages are waiting for the room",
        ...idOf(typeof message === "string" ? message : ""),
      } satisfies ServerMessage),
    );
  }

  async message(ws: RoomSocket, message: string | ArrayBuffer): Promise<void> {
    const att = ws.attachment();
    const send = (m: ServerMessage) => this.deliverTo(ws, JSON.stringify(m));
    const bytes =
      typeof message === "string" ? new TextEncoder().encode(message).byteLength : message.byteLength;
    const slow =
      this.messageLimit.allow(`${att.userId}:${att.machineId ?? "-"}`) > 0
        ? `at most ${MESSAGES_PER_SEC} messages a second`
        : this.userLimit.allow(att.userId) > 0
          ? `at most ${USER_MESSAGES_PER_SEC} messages a second across your machines`
          : !this.userBytes.spend(att.userId, bytes)
            ? `at most ${USER_BYTES_PER_SEC} bytes a second across your machines`
            : null;
    if (slow)
      return send({
        type: "error",
        code: "rate_limited",
        message: `slow down: ${slow}`,
        ...idOf(typeof message === "string" ? message : ""),
      });
    if (!(await this.recheck(ws, att))) return;
    await this.recheckWatchers(ws);
    // Closed while this message awaited the checks (its user removed, its machine forgotten): nobody is left to
    // answer, and applying it could put back what the removal just took out. Nothing awaits from here to apply.
    if (!ws.isOpen()) return;
    if (typeof message !== "string" || bytes > MAX_SYNC_MESSAGE_BYTES)
      return send({
        type: "error",
        code: "bad_message",
        message: `send JSON text messages under ${MAX_SYNC_MESSAGE_BYTES} bytes`,
        ...idOf(typeof message === "string" ? message : ""),
      });
    let raw: unknown;
    try {
      raw = JSON.parse(message);
    } catch {
      return send({ type: "error", code: "bad_message", message: "not JSON", ...idOf(message) });
    }
    const parsed = ClientMessageSchema.safeParse(raw);
    if (!parsed.success)
      return send({
        type: "error",
        code: "bad_message",
        message: parsed.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; ")
          .slice(0, 500),
        ...idOf(raw),
      });
    const msg = parsed.data;
    // A browser session observes: it may watch, ping and acknowledge, never speak for a machine.
    if (!att.tokenId && !["watch", "ping", "clash_ack"].includes(msg.type))
      return send({ type: "error", id: msg.id, code: "forbidden", message: "the dashboard can only watch" });
    // The full room state goes to a socket once (it can be megabytes); after that the socket follows deltas.
    if ((msg.type === "hello" || msg.type === "watch") && ws.attachment().stateSent)
      return send({
        type: "error",
        id: msg.id,
        code: "bad_message",
        message: "this connection already has the room state; reconnect to start over",
      });
    if (msg.type === "hello") {
      if (att.machineId && att.machineId !== msg.machineId)
        return send({
          type: "error",
          id: msg.id,
          code: "forbidden",
          message: "a socket speaks for one machine",
        });
      // Lane owners are who signed in, not what the client says.
      for (const l of msg.lanes) l.owner = { login: att.login };
    } else if (msg.type !== "ping" && msg.type !== "watch" && att.tokenId && !att.machineId) {
      return send({ type: "error", id: msg.id, code: "bad_message", message: "send hello first" });
    }
    if (msg.type === "lane_update") msg.lane.owner = { login: att.login };
    const now = new Date().toISOString();
    const machineId = msg.type === "hello" ? msg.machineId : (att.machineId ?? "");
    const known = this.clashIds();
    // Machines with an open socket, which a hello never replaces (only a hello can replace a machine).
    const connected = new Set<string>();
    if (msg.type === "hello")
      for (const other of this.host.sockets()) {
        const id = other.isOpen() ? other.attachment().machineId : null;
        if (id) connected.add(id);
      }
    const crossRepo = await this.crossRepo();
    const out = this.room.apply(msg, {
      machineId,
      userId: att.userId,
      now,
      config: RULES,
      connected,
      ...(crossRepo ? { crossRepo } : {}),
    });
    try {
      this.persist(out, known, { machineId, messageId: msg.id });
    } catch (err) {
      // Nothing is acknowledged or broadcast unless it is stored: drop the in-memory change and say so.
      console.error(`room: could not store ${msg.type} ${msg.id}: ${String(err)}`);
      await reportError(this.host.env, err, { where: "room.persist", message_type: msg.type });
      this.room = this.load();
      return send({
        type: "error",
        id: msg.id,
        code: "internal",
        message: "the room could not store this change; it will be retried",
      });
    }
    const current = ws.attachment();
    if (msg.type === "hello" && !out.reply.some((m) => m.type === "error")) current.machineId = msg.machineId;
    if (out.reply.some((m) => m.type === "room_state")) current.stateSent = true;
    ws.attach(current);
    await this.deliver(out, ws);
    if (msg.type === "hello") await markActiveDev(d1(this.host.env.DB), att.orgId, att.userId, now);
    if (msg.type === "clash_ack" && !out.reply.some((m) => m.type === "error"))
      await auditFromEnv(this.host.env, att.orgId, "clash.ack", att.userId, {
        repoId: att.repoId,
        clashId: msg.clashId,
      });
  }

  /**
   * Watching sockets (the dashboard) rarely send anything, so before the room applies a change, other sockets
   * whose last check is due are re-checked, oldest first and at most RECHECKS_PER_EVENT of them: a revoked token,
   * ended session or removed member is closed before the broadcast. Done before applying, so apply, persist and
   * broadcast stay one uninterrupted step (ordered deltas), and a failed check is logged and retried next time
   * rather than dropping the broadcast.
   */
  private async recheckWatchers(except?: RoomSocket): Promise<void> {
    const due = [...this.host.sockets()]
      .map((ws) => ({ ws, att: ws.attachment() }))
      .filter(({ ws, att }) => ws !== except && this.due(att))
      .sort((a, b) => a.att.checkedAt - b.att.checkedAt)
      .slice(0, RECHECKS_PER_EVENT);
    await Promise.all(due.map(({ ws, att }) => this.recheck(ws, att)));
  }

  /** Expires claims and lanes on schedule, and writes queued clash records. */
  async alarm(): Promise<void> {
    await this.recheckWatchers();
    const now = new Date().toISOString();
    const known = this.clashIds();
    const out = this.room.tick(now, RULES);
    this.persist(out, known);
    await this.deliver(out, null, true);
  }

  /** Live counts for the dashboard's org overview. */
  summary(): RoomSummary {
    const st = this.room.state();
    const open = st.clashes.filter((c) => c.state === "open");
    return {
      lanes: st.lanes.filter((l) => l.status === "active").length,
      agents: st.lanes.reduce((n, l) => n + l.agents.length, 0),
      openHigh: open.filter((c) => c.severity === "high").length,
      openWarn: open.filter((c) => c.severity === "warn").length,
    };
  }

  private clashIds(): Set<string> {
    return new Set(this.room.state().clashes.map((c) => c.id));
  }

  /**
   * This repository's surface or another's changed: reload, and recompute every lane's R11 against it, so a clash
   * opens or closes without waiting for a lane update.
   */
  async surfaceChanged(): Promise<void> {
    this.crossRepoCache = null;
    const crossRepo = await this.crossRepo();
    if (!crossRepo) return;
    const known = this.clashIds();
    const out = this.room.recompute(new Date().toISOString(), RULES, crossRepo);
    this.persist(out, known);
    await this.deliver(out, null);
  }

  /**
   * What R11 compares lanes with (ADR 0037): the packages this repository builds (its last surface upload) and the
   * org's other repositories that use them. Cached; reloaded after surfaceChanged() or CONSUMERS_TTL_MS. Null when
   * the repository has no surface yet. A failed read is logged; the last value is kept and retried after a minute.
   */
  async crossRepo(): Promise<RoomCrossRepo | null> {
    if (this.crossRepoCache && Date.now() - this.crossRepoCache.at < CONSUMERS_TTL_MS)
      return this.crossRepoCache.value;
    const repoId = this.meta("repo");
    if (!repoId) return null;
    try {
      const db = d1(this.host.env.DB);
      const own = await db.first<{ hashed: number; json: string }>(
        "SELECT hashed, json FROM repo_surfaces WHERE repo_id = ?",
        repoId,
      );
      const value: RoomCrossRepo | null = own
        ? {
            hashed: own.hashed === 1,
            produces: RepoSurfaceSchema.parse(JSON.parse(own.json)).produces,
            consumers: (await repoConsumers(db, repoId)).consumers,
          }
        : null;
      this.crossRepoCache = { at: Date.now(), value };
      return value;
    } catch (err) {
      console.error(
        `room: cross-repository surface for ${repoId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      // Keep what it had (or nothing) and try again in a minute, not on every message while the database is out.
      const value = this.crossRepoCache?.value ?? null;
      this.crossRepoCache = { at: Date.now() - CONSUMERS_TTL_MS + RETRY_AFTER_MS, value };
      return value;
    }
  }

  private meta(key: "repo" | "org" | "org_slug" | "repo_name"): string | null {
    const row = this.host.sql.exec("SELECT value FROM meta WHERE key = ?", key)[0];
    return row ? String(row.value) : null;
  }

  /** Slack alert for a new high clash (a no-op unless the org connected Slack). */
  private alert(clash: Clash): Promise<boolean> {
    const orgId = this.meta("org");
    const repoId = this.meta("repo");
    if (!orgId || !repoId) return Promise.resolve(false);
    const link = `${this.host.env.APP_URL}/${this.meta("org_slug") ?? ""}/repos/${repoId}?clash=${clash.id}`;
    const repo = { displayName: this.meta("repo_name") ?? "a repository" };
    return notify(
      this.host.env,
      orgId,
      "highClashes",
      `clash:${repoId}:${clash.id}`,
      clashMessage(clash, repo, link),
    );
  }

  /**
   * Writes queued clash changes to the clash history and the audit log: at most CLASH_LOG_BATCH clashes, and at
   * most once per CLASH_LOG_FLUSH_MS (the first change in a quiet room goes at once). Each clash's changes since
   * the last flush are coalesced: one that opened and resolved in between leaves no record. Returns whether
   * records are left for a later flush.
   */
  private async flushClashLog(): Promise<boolean> {
    const { sql } = this.host;
    const pending = () => Number(sql.exec("SELECT count(*) AS n FROM clash_log")[0]?.n ?? 0) > 0;
    if (!pending() || Date.now() - this.flushedAt < CLASH_LOG_FLUSH_MS) return pending();
    const repoId = this.meta("repo");
    const orgId = this.meta("org");
    if (!repoId || !orgId) return false;
    this.flushedAt = Date.now();
    const rows = sql.exec(
      "SELECT id, json, opened, resolved_at, at FROM clash_log ORDER BY at LIMIT ?",
      CLASH_LOG_BATCH,
    ) as { id: string; json: string | null; opened: number; resolved_at: string | null; at: number }[];
    const opened: Clash[] = [];
    const resolved: string[] = [];
    const audit: Parameters<typeof appendAuditMany>[2] = [];
    for (const r of rows) {
      if (r.resolved_at) {
        if (r.opened) continue; // opened and resolved since the last flush
        resolved.push(r.id);
        audit.push({ type: "clash.resolve", actor: "system", data: { repoId, clashId: r.id } });
      } else if (r.json) {
        const clash = JSON.parse(r.json) as Clash;
        opened.push(clash);
        if (r.opened)
          audit.push({
            type: "clash.open",
            actor: "system",
            data: { repoId, clashId: clash.id, rule: clash.rule, severity: clash.severity },
          });
      }
    }
    try {
      // History first: its writes are upserts, so a retry after a failed audit append repeats nothing.
      const db = d1(this.host.env.DB);
      const at = new Date().toISOString();
      if (opened.length || resolved.length) await recordClashes(db, repoId, opened, resolved, at);
      if (audit.length) await appendAuditMany(db, orgId, audit);
      sql.transaction(() => {
        for (const r of rows) sql.exec("DELETE FROM clash_log WHERE id = ? AND at = ?", r.id, r.at);
      });
    } catch (err) {
      console.error(`room: could not record clash history, will retry: ${String(err)}`);
      await reportError(this.host.env, err, { where: "room.clash_log" });
    }
    return pending();
  }

  /**
   * Closes the sockets of machines the room forgot: the room refuses what they send until they say hello again,
   * so the client reconnects (and re-registers, if it still has room).
   */
  private closeForgotten(machineIds: readonly string[]): void {
    if (!machineIds.length) return;
    const gone = new Set(machineIds);
    for (const ws of this.host.sockets()) {
      const id = ws.attachment().machineId;
      if (!id || !gone.has(id) || !ws.isOpen()) continue;
      try {
        ws.close(4003, "this machine was forgotten; reconnect");
      } catch (err) {
        console.warn(`room: dropping a closed socket: ${String(err)}`);
      }
    }
  }

  /** Replies, broadcasts, records history, and (after changes or on alarms) schedules the next alarm. */
  private async deliver(out: RoomOutput, sender: RoomSocket | null, reschedule = false): Promise<void> {
    if (sender) for (const m of out.reply) this.deliverTo(sender, JSON.stringify(m));
    this.closeForgotten(out.forgottenMachines ?? []);
    for (const m of out.broadcast) {
      const text = JSON.stringify(m);
      for (const ws of this.host.sockets()) this.deliverTo(ws, text);
    }
    const alerts = out.newHighClashes.slice(0, ALERTS_PER_EVENT);
    if (out.newHighClashes.length > alerts.length)
      console.warn(
        `room: ${out.newHighClashes.length - alerts.length} high clashes opened without a Slack alert`,
      );
    const more = await this.flushClashLog();
    const next = this.room.nextAlarm(new Date().toISOString());
    const times = [next ? Date.parse(next) : null, more ? this.flushedAt + CLASH_LOG_FLUSH_MS : null].filter(
      (t): t is number => t !== null,
    );
    await Promise.all([
      out.broadcast.length || reschedule || more
        ? this.host.setAlarm(times.length ? Math.min(...times) : null)
        : undefined,
      ...alerts.map((clash) => this.alert(clash)),
    ]);
  }
}

/** The message id, when an unusable message still has one (so the sender can stop retrying it). */
function idOf(raw: unknown): { id?: string } {
  if (typeof raw === "string") {
    const m = /"id"\s*:\s*"([^"]{1,64})"/.exec(raw.slice(0, 200));
    return m ? { id: m[1]! } : {};
  }
  const id = raw && typeof raw === "object" ? (raw as { id?: unknown }).id : undefined;
  return typeof id === "string" && id.length <= 64 ? { id } : {};
}
