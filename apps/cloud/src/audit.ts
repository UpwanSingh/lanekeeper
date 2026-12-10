// The organization's audit log (PLAN.md §24): a hash chain per org in the relational store, verification, export
// (JSONL, CSV with SIEM-friendly field names), retention with a verifiable anchor, and a daily JSONL archive (R2 on
// Cloudflare, a directory on the self-host). Recording never breaks the action it records: a failure is logged.
import { canonicalJson } from "@lanekeeper/protocol";
import { sha256Hex } from "@lanekeeper/protocol/hash";
import type { AppEnv } from "./auth.ts";
import type { Plan } from "./billing/state.ts";
import { type Db, d1 } from "./db.ts";
import { orgPlan } from "./plans.ts";
import { historyDays, pruneHistory } from "./store.ts";

export const GENESIS = "0".repeat(64);

export type AuditType =
  | "member.invite"
  | "member.invite_revoke"
  | "member.join"
  | "member.remove"
  | "member.role"
  | "token.create"
  | "token.revoke"
  | "repo.link"
  | "oidc.approve"
  | "oidc.remove"
  | "sso.roles_update"
  | "sso.roles_remove"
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
  | "queue.joined"
  | "queue.approved"
  | "queue.landed"
  | "queue.removed"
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
  /** Present when there is more to check: the last checked event, to continue from in the next call. */
  next?: { after: number; hash: string };
}

/** Most events one verification call checks (hashing is the CPU cost of a request). */
export const VERIFY_PAGE = 1000;

/**
 * Walks up to VERIFY_PAGE events of the chain, checking every link, every hash and that no sequence number is
 * missing. It starts at the anchor, or at `from` (the last event a previous call checked, from its `next`); a
 * starting point the retention period has since removed starts over at the anchor.
 */
export async function verifyAudit(
  db: Db,
  orgId: string,
  from?: { seq: number; hash: string },
): Promise<AuditVerdict> {
  const a = await anchor(db, orgId);
  const start = from && from.seq >= a.seq ? from : a;
  let prev = start.hash;
  let expected = start.seq + 1;
  let count = 0;
  const page = await listAudit(db, orgId, { afterSeq: start.seq, limit: VERIFY_PAGE });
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
  const verdict: AuditVerdict = { ok: true, count, anchorSeq: a.seq, lastSeq: expected - 1 };
  return page.length === VERIFY_PAGE ? { ...verdict, next: { after: expected - 1, hash: prev } } : verdict;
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

/**
 * How long the org keeps events. On Enterprise: the owner's choice, else 365 days. Below it (a downgrade): 90 days,
 * or the owner's shorter choice; a longer one waits for Enterprise to apply again.
 */
export function retentionFor(plan: Plan, chosen: number | null): number {
  return plan === "enterprise" ? (chosen ?? 365) : Math.min(chosen ?? 90, 90);
}

export async function retentionDays(db: Db, orgId: string, plan: Plan): Promise<number> {
  const s = await db.first<{ retention_days: number | null }>(
    "SELECT retention_days FROM audit_state WHERE org_id = ?",
    orgId,
  );
  return retentionFor(plan, s?.retention_days ?? null);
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
 * Database queries and archive writes one run of the daily job may make: under the 50 subrequests a Workers Free
 * invocation allows. Orgs it doesn't reach wait for the next run (the cron runs every 15 minutes).
 */
export const DAILY_BUDGET = 40;
/** The most finishing one org costs once its archive is current: plan (2), retention, anchor, history, done mark. */
const ORG_FINISH_COST = 7;
/** What archiving one day costs: find it, read it, write the file, record it. */
const ARCHIVE_DAY_COST = 4;

/**
 * The daily job, a bounded batch at a time. Per org not yet done today (least recently done first): archives each
 * finished day with events not archived yet (when an archive is configured), removes audit events older than the
 * retention period (moving the anchor to the last removed event so the rest still verifies), and removes clash
 * history, CI reports and usage older than the plan keeps. It stops before `budget` queries; an org whose archive
 * is behind resumes where it stopped. `remaining` says whether orgs are left for another run.
 */
export async function auditDaily(
  db: Db,
  archive: AuditArchive | undefined,
  now = new Date(),
  budget = DAILY_BUDGET,
  env: Pick<AppEnv, "SELF_HOSTED"> = {},
): Promise<{ done: number; remaining: boolean }> {
  const today = now.toISOString().slice(0, 10);
  const batch = Math.max(1, Math.floor(budget / ORG_FINISH_COST));
  const orgs = await db.all<{
    org_id: string;
    archived_through: string | null;
    retention_days: number | null;
  }>(
    `SELECT o.id AS org_id, s.archived_through, s.retention_days FROM orgs o
       LEFT JOIN audit_state s ON s.org_id = o.id
      WHERE s.daily_done_on IS NULL OR s.daily_done_on < ?
      ORDER BY COALESCE(s.daily_done_on, ''), o.id LIMIT ?`,
    today,
    batch,
  );
  let spent = 1;
  let done = 0;
  for (const o of orgs) {
    if (spent + ORG_FINISH_COST > budget) return { done, remaining: true };
    try {
      if (archive) {
        let from = o.archived_through ? nextDay(o.archived_through) : null;
        for (;;) {
          if (spent + ARCHIVE_DAY_COST + ORG_FINISH_COST > budget) return { done, remaining: true };
          spent++;
          const next = await db.first<{ day: string | null }>(
            "SELECT substr(MIN(at), 1, 10) AS day FROM audit_events WHERE org_id = ? AND at >= ?",
            o.org_id,
            from ? `${from}T00:00:00.000Z` : "",
          );
          const day = next?.day;
          if (!day || day >= today) break;
          spent += 3;
          const events = (
            await db.all<Record<string, string | number>>(
              `SELECT seq, at, type, actor, data_json, prev_hash, hash FROM audit_events
                WHERE org_id = ? AND at >= ? AND at < ? ORDER BY seq`,
              o.org_id,
              `${day}T00:00:00.000Z`,
              `${nextDay(day)}T00:00:00.000Z`,
            )
          ).map(toEvent);
          await archive.put(`audit/${o.org_id}/${day}.jsonl`, auditJsonl(events));
          await db.run(
            `INSERT INTO audit_state (org_id, archived_through) VALUES (?, ?)
             ON CONFLICT (org_id) DO UPDATE SET archived_through = excluded.archived_through`,
            o.org_id,
            day,
          );
          from = nextDay(day);
        }
      }
      const plan = await orgPlan(env, db, o.org_id, now);
      const days = retentionFor(plan, o.retention_days);
      spent += 3;
      const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
      const last = await db.first<{ seq: number; hash: string }>(
        "SELECT seq, hash FROM audit_events WHERE org_id = ? AND at < ? ORDER BY seq DESC LIMIT 1",
        o.org_id,
        cutoff,
      );
      if (last) {
        spent++;
        await db.batch([
          {
            sql: `INSERT INTO audit_state (org_id, anchor_seq, anchor_hash) VALUES (?, ?, ?)
                  ON CONFLICT (org_id) DO UPDATE SET anchor_seq = excluded.anchor_seq, anchor_hash = excluded.anchor_hash`,
            params: [o.org_id, last.seq, last.hash],
          },
          { sql: "DELETE FROM audit_events WHERE org_id = ? AND seq <= ?", params: [o.org_id, last.seq] },
        ]);
      }
      spent++;
      await pruneHistory(db, o.org_id, historyDays(plan), now.getTime());
    } catch (err) {
      console.error(`audit: daily job for org ${o.org_id}: ${String(err)}`);
    }
    // Done for today even after an error, so one broken org can't hold back the others; it is retried tomorrow.
    spent++;
    await db
      .run(
        `INSERT INTO audit_state (org_id, daily_done_on) VALUES (?, ?)
         ON CONFLICT (org_id) DO UPDATE SET daily_done_on = excluded.daily_done_on`,
        o.org_id,
        today,
      )
      .catch((err) =>
        console.error(`audit: could not mark org ${o.org_id} done for ${today}: ${String(err)}`),
      );
    done++;
  }
  return { done, remaining: orgs.length === batch };
}

const nextDay = (day: string) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
