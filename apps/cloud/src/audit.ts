// The organization's audit log (PLAN.md §24): a hash chain per org in the relational store, verification, export
// (JSONL, CSV with SIEM-friendly field names), retention with a verifiable anchor, and a daily JSONL archive (R2 on
// Cloudflare, a directory on the self-host). Recording never breaks the action it records: a failure is logged.
import { canonicalJson } from "@lanekeeper/protocol";
import { sha256Hex } from "@lanekeeper/protocol/hash";
import type { AppEnv } from "./auth.ts";
import { effectivePlan } from "./billing/state.ts";
import { type Db, d1 } from "./db.ts";
import { getBilling } from "./store.ts";

export const GENESIS = "0".repeat(64);

export type AuditType =
  | "member.invite"
  | "member.join"
  | "member.remove"
  | "member.role"
  | "token.create"
  | "token.revoke"
  | "repo.link"
  | "slack.connect"
  | "slack.update"
  | "slack.disconnect"
  | "sso.update"
  | "sso.remove"
  | "budget.update"
  | "billing.update"
  | "ci.verdict"
  | "clash.open"
  | "clash.ack"
  | "clash.resolve"
  | "audit.retention"
  | "policy.update"
  | "policy.remove"
  | "domain.add"
  | "domain.verify"
  | "domain.remove"
  | "scim.enable"
  | "scim.disable"
  | "scim.provision"
  | "scim.activate"
  | "scim.deactivate"
  | "scim.delete";

export interface AuditEvent {
  seq: number;
  at: string;
  type: string;
  actor: string;
  data: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

const hashOf = (prev: string, e: Pick<AuditEvent, "seq" | "at" | "type" | "actor" | "data">) =>
  sha256Hex(prev + canonicalJson({ seq: e.seq, at: e.at, type: e.type, actor: e.actor, data: e.data }));

async function anchor(db: Db, orgId: string): Promise<{ seq: number; hash: string }> {
  const s = await db.first<{ anchor_seq: number; anchor_hash: string }>(
    "SELECT anchor_seq, anchor_hash FROM audit_state WHERE org_id = ?",
    orgId,
  );
  return { seq: s?.anchor_seq ?? 0, hash: s?.anchor_hash ?? GENESIS };
}

/**
 * Appends one event to the org's chain. Two writers racing for the same sequence number collide on the primary key;
 * the loser re-reads the head and tries again, so the chain stays linear.
 */
export function appendAudit(
  db: Db,
  orgId: string,
  type: AuditType,
  actor: string,
  data: Record<string, unknown> = {},
): Promise<void> {
  return appendAuditMany(db, orgId, [{ type, actor, data }]);
}

/**
 * Appends several events in order with one head read and one transaction, retrying the whole batch when another
 * writer took a sequence number first (so a room resolving ten clashes makes two D1 round-trips, not twenty).
 */
export async function appendAuditMany(
  db: Db,
  orgId: string,
  events: { type: AuditType; actor: string; data?: Record<string, unknown> }[],
): Promise<void> {
  if (!events.length) return;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const head =
        (await db.first<{ seq: number; hash: string }>(
          "SELECT seq, hash FROM audit_events WHERE org_id = ? ORDER BY seq DESC LIMIT 1",
          orgId,
        )) ?? (await anchor(db, orgId));
      const at = new Date().toISOString();
      let prev = head;
      const statements = events.map((e) => {
        const data = e.data ?? {};
        const event = { seq: prev.seq + 1, at, type: e.type, actor: e.actor, data };
        const hash = hashOf(prev.hash, event);
        const params = [orgId, event.seq, at, e.type, e.actor, canonicalJson(data), prev.hash, hash];
        prev = { seq: event.seq, hash };
        return {
          sql: "INSERT INTO audit_events (org_id, seq, at, type, actor, data_json, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          params,
        };
      });
      await db.batch(statements);
      return;
    } catch (err) {
      const conflict = /UNIQUE|PRIMARY KEY|constraint/i.test(String(err));
      if (!conflict || attempt === 4) {
        const types = [...new Set(events.map((e) => e.type))].join(", ");
        console.error(`audit: could not record ${types} for org ${orgId}: ${String(err)}`);
        return;
      }
    }
  }
}

/** `appendAudit` from places that only hold the environment (the room, webhooks). */
export const auditFromEnv = (env: AppEnv, orgId: string, type: AuditType, actor: string, data = {}) =>
  appendAudit(d1(env.DB), orgId, type, actor, data);

const toEvent = (r: Record<string, string | number>): AuditEvent => ({
  seq: Number(r.seq),
  at: String(r.at),
  type: String(r.type),
  actor: String(r.actor),
  data: JSON.parse(String(r.data_json)) as Record<string, unknown>,
  prevHash: String(r.prev_hash),
  hash: String(r.hash),
});

export async function listAudit(
  db: Db,
  orgId: string,
  opts: { afterSeq?: number; limit?: number; type?: string } = {},
): Promise<AuditEvent[]> {
  const rows = await db.all<Record<string, string | number>>(
    `SELECT seq, at, type, actor, data_json, prev_hash, hash FROM audit_events
      WHERE org_id = ? AND seq > ? AND (? IS NULL OR type = ?) ORDER BY seq LIMIT ?`,
    orgId,
    opts.afterSeq ?? 0,
    opts.type ?? null,
    opts.type ?? null,
    Math.min(opts.limit ?? 200, 5000),
  );
  return rows.map(toEvent);
}

export interface AuditVerdict {
  ok: boolean;
  count: number;
  /** The anchor the chain starts from (0 and the genesis hash until retention removes events). */
  anchorSeq: number;
  lastSeq: number;
  brokenAt?: number;
  reason?: string;
}

/** Walks the chain from its anchor, checking every link, every hash and that no sequence number is missing. */
export async function verifyAudit(db: Db, orgId: string): Promise<AuditVerdict> {
  const a = await anchor(db, orgId);
  let prev = a.hash;
  let expected = a.seq + 1;
  let count = 0;
  for (;;) {
    const page = await listAudit(db, orgId, { afterSeq: expected - 1, limit: 1000 });
    if (page.length === 0) break;
    for (const e of page) {
      const fail = (reason: string): AuditVerdict => ({
        ok: false,
        count,
        anchorSeq: a.seq,
        lastSeq: e.seq,
        brokenAt: e.seq,
        reason,
      });
      if (e.seq !== expected) return fail(`event ${expected} is missing`);
      if (e.prevHash !== prev) return fail(`event ${e.seq} doesn't link to the event before it`);
      if (hashOf(prev, e) !== e.hash) return fail(`event ${e.seq} was changed after it was recorded`);
      prev = e.hash;
      expected++;
      count++;
    }
  }
  return { ok: true, count, anchorSeq: a.seq, lastSeq: expected - 1 };
}

/** CSV with field names SIEMs map without configuration. */
export function auditCsv(events: AuditEvent[]): string {
  const cell = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
  const lines = events.map((e) =>
    [String(e.seq), e.at, e.type, e.actor, canonicalJson(e.data), e.prevHash, e.hash].map(cell).join(","),
  );
  return `${["sequence", "timestamp", "event_type", "actor_id", "details", "prev_hash", "hash"].join(",")}\n${lines.join("\n")}${lines.length ? "\n" : ""}`;
}

export const auditJsonl = (events: AuditEvent[]) =>
  events
    .map((e) =>
      JSON.stringify({
        sequence: e.seq,
        timestamp: e.at,
        event_type: e.type,
        actor_id: e.actor,
        details: e.data,
        prev_hash: e.prevHash,
        hash: e.hash,
      }),
    )
    .join("\n") + (events.length ? "\n" : "");

/** How long the org keeps events: the owner's choice, else 365 days on Enterprise and 90 on other plans. */
export async function retentionDays(db: Db, orgId: string): Promise<number> {
  const s = await db.first<{ retention_days: number | null }>(
    "SELECT retention_days FROM audit_state WHERE org_id = ?",
    orgId,
  );
  if (s?.retention_days) return s.retention_days;
  return effectivePlan(await getBilling(db, orgId), new Date().toISOString()) === "enterprise" ? 365 : 90;
}

export async function setRetention(db: Db, orgId: string, days: number): Promise<void> {
  await db.run(
    `INSERT INTO audit_state (org_id, retention_days) VALUES (?, ?)
     ON CONFLICT (org_id) DO UPDATE SET retention_days = excluded.retention_days`,
    orgId,
    days,
  );
}

/** Where daily JSONL archives go: an R2 bucket on Cloudflare, a directory on the self-host. */
export interface AuditArchive {
  put(key: string, value: string): Promise<unknown>;
}

/**
 * The daily job, per org: archives each finished day not archived yet (when an archive is configured), then removes
 * events older than the retention period, moving the anchor to the last removed event so the rest still verifies.
 */
export async function auditDaily(db: Db, archive: AuditArchive | undefined, now = new Date()): Promise<void> {
  const today = now.toISOString().slice(0, 10);
  const orgs = await db.all<{ org_id: string; first_day: string; archived_through: string | null }>(
    `SELECT e.org_id, substr(MIN(e.at), 1, 10) AS first_day, s.archived_through
       FROM audit_events e LEFT JOIN audit_state s ON s.org_id = e.org_id GROUP BY e.org_id`,
  );
  for (const o of orgs) {
    try {
      if (archive) {
        let day = o.archived_through ? nextDay(o.archived_through) : o.first_day;
        for (let n = 0; day < today && n < 31; n++, day = nextDay(day)) {
          const events = (
            await db.all<Record<string, string | number>>(
              `SELECT seq, at, type, actor, data_json, prev_hash, hash FROM audit_events
                WHERE org_id = ? AND at >= ? AND at < ? ORDER BY seq`,
              o.org_id,
              `${day}T00:00:00.000Z`,
              `${nextDay(day)}T00:00:00.000Z`,
            )
          ).map(toEvent);
          if (events.length) await archive.put(`audit/${o.org_id}/${day}.jsonl`, auditJsonl(events));
          await db.run(
            `INSERT INTO audit_state (org_id, archived_through) VALUES (?, ?)
             ON CONFLICT (org_id) DO UPDATE SET archived_through = excluded.archived_through`,
            o.org_id,
            day,
          );
        }
      }
      const cutoff = new Date(now.getTime() - (await retentionDays(db, o.org_id)) * 86_400_000).toISOString();
      const last = await db.first<{ seq: number; hash: string }>(
        "SELECT seq, hash FROM audit_events WHERE org_id = ? AND at < ? ORDER BY seq DESC LIMIT 1",
        o.org_id,
        cutoff,
      );
      if (!last) continue;
      await db.batch([
        {
          sql: `INSERT INTO audit_state (org_id, anchor_seq, anchor_hash) VALUES (?, ?, ?)
                ON CONFLICT (org_id) DO UPDATE SET anchor_seq = excluded.anchor_seq, anchor_hash = excluded.anchor_hash`,
          params: [o.org_id, last.seq, last.hash],
        },
        { sql: "DELETE FROM audit_events WHERE org_id = ? AND seq <= ?", params: [o.org_id, last.seq] },
      ]);
    } catch (err) {
      console.error(`audit: daily job for org ${o.org_id}: ${String(err)}`);
    }
  }
}

const nextDay = (day: string) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
