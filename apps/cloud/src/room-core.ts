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
  type ServerMessage,
} from "@lanekeeper/protocol";
import { Room, type RoomOutput, type RoomSnapshot } from "@lanekeeper/room";
import { rulesConfigFrom } from "@lanekeeper/rules";
import { appendAuditMany, auditFromEnv } from "./audit.ts";
import type { AppEnv } from "./auth.ts";
import { effectivePlan, planAllows } from "./billing/state.ts";
import { d1 } from "./db.ts";
import { reportError } from "./errors.ts";
import { tokenBucket } from "./ratelimit.ts";
import { clashMessage, notify } from "./slack.ts";
import { getBilling, markActiveDev, recordClashes } from "./store.ts";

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

const TABLES = [
  "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS lanes (id TEXT PRIMARY KEY, json TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS change_sets (lane_id TEXT PRIMARY KEY, json TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS claims (id TEXT PRIMARY KEY, lane_id TEXT NOT NULL, json TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS clashes (id TEXT PRIMARY KEY, json TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS machines (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, seen TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS claim_results (id TEXT PRIMARY KEY, json TEXT NOT NULL, at INTEGER NOT NULL)",
];

/**
 * Messages one socket may send: 200 at once, then 20 a second. A daemon sends one per edit, claim or ping, far
 * below it; a client past it gets `rate_limited` (the sync client then reconnects with backoff) instead of making
 * the room apply, persist and broadcast every message. Keyed by user and machine, so one token's many sockets
 * share a budget until each says hello (and the room caps machines).
 */
const MESSAGE_BURST = 200;
const MESSAGES_PER_SEC = 20;

export class RoomCore {
  private room: Room;
  private readonly host: RoomHost;
  private readonly messageLimit = tokenBucket(MESSAGE_BURST, MESSAGES_PER_SEC);

  constructor(host: RoomHost) {
    this.host = host;
    for (const t of TABLES) host.sql.exec(t);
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
    const machines = rows<{ id: string; user_id: string; seen: string }>(
      "SELECT id, user_id, seen FROM machines",
    );
    const snapshot: RoomSnapshot = {
      version: Number(meta.version ?? 0),
      lanes: json("lanes"),
      changeSets: json("change_sets"),
      claims: json("claims"),
      clashes: json("clashes"),
      seen: Object.fromEntries(machines.map((m) => [m.id, JSON.parse(m.seen) as string[]])),
      machines: Object.fromEntries(machines.map((m) => [m.id, m.user_id])),
      claimResults: Object.fromEntries(
        rows<{ id: string; json: string }>("SELECT id, json FROM claim_results").map((r) => [
          r.id,
          JSON.parse(r.json) as ServerMessage,
        ]),
      ),
    };
    return new Room(snapshot);
  }

  /** Writes what a message or alarm changed, in one transaction. */
  private persist(out: RoomOutput, from?: { machineId: string; messageId: string }): void {
    const { sql } = this.host;
    const put = (q: string, ...params: (string | number)[]) => void sql.exec(q, ...params);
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
        for (const c of d.clashes ?? [])
          put("INSERT OR REPLACE INTO clashes (id, json) VALUES (?, ?)", c.id, JSON.stringify(c));
        for (const id of d.removedLanes ?? []) {
          put("DELETE FROM lanes WHERE id = ?", id);
          put("DELETE FROM change_sets WHERE lane_id = ?", id);
          put("DELETE FROM claims WHERE lane_id = ?", id);
        }
        for (const id of d.removedClaims ?? []) put("DELETE FROM claims WHERE id = ?", id);
        for (const id of d.resolvedClashes ?? []) put("DELETE FROM clashes WHERE id = ?", id);
        put("INSERT OR REPLACE INTO meta (key, value) VALUES ('version', ?)", String(m.version));
      }
      if (from) {
        const rec = this.room.machineRecord(from.machineId);
        if (rec.userId)
          put(
            "INSERT OR REPLACE INTO machines (id, user_id, seen) VALUES (?, ?, ?)",
            from.machineId,
            rec.userId,
            JSON.stringify(rec.seen),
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

  /**
   * Closes the socket when its token was revoked, its session ended, its user left the org, or the org's Team
   * plan lapsed.
   */
  private async stillAllowed(ws: RoomSocket, att: Attachment): Promise<boolean> {
    const every = Number(this.host.env.ROOM_RECHECK_MS ?? RECHECK_MS);
    if (Date.now() - att.checkedAt < every) return true;
    const db = d1(this.host.env.DB);
    const member = await db.first(
      "SELECT 1 FROM memberships WHERE org_id = ? AND user_id = ?",
      att.orgId,
      att.userId,
    );
    const token = att.tokenId
      ? await db.first("SELECT 1 FROM api_tokens WHERE id = ? AND revoked_at IS NULL", att.tokenId)
      : att.sessionHash
        ? await db.first(
            "SELECT 1 FROM web_sessions WHERE id_hash = ? AND expires_at > ?",
            att.sessionHash,
            new Date().toISOString(),
          )
        : true;
    if (!member || !token) {
      ws.close(4001, "access revoked");
      return false;
    }
    if (!planAllows(effectivePlan(await getBilling(db, att.orgId), new Date().toISOString()), "team")) {
      ws.close(4002, "team sync needs the Team plan");
      return false;
    }
    att.checkedAt = Date.now();
    ws.attach(att);
    return true;
  }

  async message(ws: RoomSocket, message: string | ArrayBuffer): Promise<void> {
    const att = ws.attachment();
    const send = (m: ServerMessage) => ws.send(JSON.stringify(m));
    if (this.messageLimit.allow(`${att.userId}:${att.machineId ?? "-"}`) > 0)
      return send({
        type: "error",
        code: "rate_limited",
        message: `slow down: at most ${MESSAGES_PER_SEC} messages a second`,
        ...idOf(typeof message === "string" ? message : ""),
      });
    if (!(await this.stillAllowed(ws, att))) return;
    await this.recheckWatchers();
    const bytes =
      typeof message === "string" ? new TextEncoder().encode(message).byteLength : message.byteLength;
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
    const out = this.room.apply(msg, { machineId, userId: att.userId, now, config: RULES });
    try {
      this.persist(out, { machineId, messageId: msg.id });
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
    if (msg.type === "hello" && !out.reply.some((m) => m.type === "error")) {
      att.machineId = msg.machineId;
      ws.attach(att);
    }
    await this.deliver(out, ws, now, known);
    if (msg.type === "hello") await markActiveDev(d1(this.host.env.DB), att.orgId, att.userId, now);
    if (msg.type === "clash_ack" && !out.reply.some((m) => m.type === "error"))
      await auditFromEnv(this.host.env, att.orgId, "clash.ack", att.userId, {
        repoId: att.repoId,
        clashId: msg.clashId,
      });
  }

  /**
   * Watching sockets (the dashboard) rarely send anything, so before the room applies a change, every other socket
   * whose last check is due is re-checked: a revoked token, ended session or removed member is closed before the
   * broadcast. Done before applying, so apply, persist and broadcast stay one uninterrupted step (ordered deltas),
   * and a failed check is logged and retried next time rather than dropping the broadcast.
   */
  private async recheckWatchers(): Promise<void> {
    await Promise.all(
      [...this.host.sockets()].map(async (ws) => {
        try {
          await this.stillAllowed(ws, ws.attachment());
        } catch (err) {
          console.warn(`room: could not re-check a socket, keeping it until the next check: ${String(err)}`);
        }
      }),
    );
  }

  /** Expires claims and lanes on schedule. */
  async alarm(): Promise<void> {
    await this.recheckWatchers();
    const now = new Date().toISOString();
    const known = this.clashIds();
    const out = this.room.tick(now, RULES);
    this.persist(out);
    await this.deliver(out, null, now, known, true);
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

  /** Replies, broadcasts, records history, and (after changes or on alarms) schedules the next alarm. */
  private async deliver(
    out: RoomOutput,
    sender: RoomSocket | null,
    now: string,
    known: Set<string>,
    reschedule = false,
  ): Promise<void> {
    for (const m of out.reply) sender?.send(JSON.stringify(m));
    for (const m of out.broadcast) {
      const text = JSON.stringify(m);
      for (const ws of this.host.sockets()) {
        try {
          ws.send(text);
        } catch (err) {
          console.warn(`room: dropping a closed socket: ${String(err)}`);
        }
      }
    }
    const opened: Clash[] = [];
    const resolved: string[] = [];
    for (const m of out.broadcast) {
      if (m.type !== "delta") continue;
      opened.push(...(m.delta.clashes ?? []));
      resolved.push(...(m.delta.resolvedClashes ?? []));
    }
    const repoId = this.meta("repo");
    const orgId = this.meta("org");
    const next = this.room.nextAlarm();
    // The audit log records clashes the room opened (not ones it re-sent) and those it resolved.
    if (orgId && repoId)
      await appendAuditMany(d1(this.host.env.DB), orgId, [
        ...opened
          .filter((c) => !known.has(c.id))
          .map((clash) => ({
            type: "clash.open" as const,
            actor: "system",
            data: { repoId, clashId: clash.id, rule: clash.rule, severity: clash.severity },
          })),
        ...resolved.map((clashId) => ({
          type: "clash.resolve" as const,
          actor: "system",
          data: { repoId, clashId },
        })),
      ]);
    await Promise.all([
      repoId && (opened.length || resolved.length)
        ? recordClashes(d1(this.host.env.DB), repoId, opened, resolved, now)
        : undefined,
      out.broadcast.length || reschedule ? this.host.setAlarm(next ? Date.parse(next) : null) : undefined,
      ...out.newHighClashes.map((clash) => this.alert(clash)),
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
