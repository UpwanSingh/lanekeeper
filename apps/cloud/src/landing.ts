// The landing queue's storage on the team service (M16, ADR 0032). The Action runs the queue in the customer's CI and
// writes the whole queue back with the version it read; the dashboard's Approve, Land and Remove make their one move
// on the stored queue the same way. Either way the server checks every entry's move against the state machine.
import {
  canonicalJson,
  canTransition,
  type LandingEntry,
  type LandingEvent,
  LandingEventSchema,
  type LandingQueue,
  LandingQueueSchema,
  MAX_QUEUE_ENTRIES,
} from "@lanekeeper/protocol";
import { appendAuditMany } from "./audit.ts";
import { newId } from "./crypto.ts";
import type { Db } from "./db.ts";

/** A pull request that leaves and comes back is a new entry, told apart by when it joined. */
const keyOf = (e: LandingEntry) => `${e.pr}@${e.enqueuedAt}`;
const isFinal = (e: LandingEntry) => e.state === "landed" || e.state === "removed";
/** Live entries leave room for the latest landed and removed ones in the stored queue. */
const MAX_LIVE = MAX_QUEUE_ENTRIES - 10;

/** Why `next` may not replace `stored`, in words for the Action's log; null when every move is allowed. */
export function refuseWrite(stored: LandingQueue, next: LandingQueue): string | null {
  if (next.repoId !== stored.repoId) return "This queue belongs to another repository.";
  if (next.baseRef !== stored.baseRef) return "This queue belongs to another base branch.";
  const before = new Map(stored.entries.map((e) => [keyOf(e), e]));
  const kept = new Set<string>();
  for (const e of next.entries) {
    const key = keyOf(e);
    kept.add(key);
    const prev = before.get(key);
    if (!prev) {
      if (e.state !== "queued" && e.state !== "waiting_approval")
        return `#${e.pr} joins as queued or waiting_approval, not ${e.state}.`;
      continue;
    }
    if (isFinal(prev)) {
      if (canonicalJson(prev) !== canonicalJson(e)) return `#${e.pr} already left the queue (${prev.state}).`;
      continue;
    }
    if (prev.state !== e.state && !canTransition(prev.state, e.state))
      return `#${e.pr} can't move from ${prev.state} to ${e.state}.`;
  }
  for (const e of stored.entries)
    if (!isFinal(e) && !kept.has(keyOf(e))) return `#${e.pr} left the queue without being removed.`;
  return null;
}

/** The entries this write landed or removed. */
export function newlyFinal(stored: LandingQueue, next: LandingQueue): LandingEntry[] {
  const wasFinal = new Set(stored.entries.filter(isFinal).map(keyOf));
  return next.entries.filter((e) => isFinal(e) && !wasFinal.has(keyOf(e)));
}

/** The entries that started waiting for an approval in this write: moved there, or joined waiting. */
export function newlyWaiting(stored: LandingQueue, next: LandingQueue): LandingEntry[] {
  const wasWaiting = new Set(stored.entries.filter((e) => e.state === "waiting_approval").map(keyOf));
  return next.entries.filter((e) => e.state === "waiting_approval" && !wasWaiting.has(keyOf(e)));
}

/** The queue as stored, or an empty one at version 0. */
export async function readQueue(db: Db, repoId: string, baseRef: string): Promise<LandingQueue> {
  const row = await db.first<{ json: string }>(
    "SELECT json FROM landing_queues WHERE repo_id = ? AND base_ref = ?",
    repoId,
    baseRef,
  );
  return row
    ? LandingQueueSchema.parse(JSON.parse(row.json))
    : { repoId, baseRef, version: 0, updatedAt: new Date(0).toISOString(), entries: [] };
}

/** The base branch whose queue was written last, if any. */
export async function latestBase(db: Db, repoId: string): Promise<string | null> {
  const row = await db.first<{ base_ref: string }>(
    "SELECT base_ref FROM landing_queues WHERE repo_id = ? ORDER BY updated_at DESC LIMIT 1",
    repoId,
  );
  return row?.base_ref ?? null;
}

/**
 * Stores `next` over `stored` if nobody wrote in between (the stored version is still the one read): the saved queue,
 * or null when it was stale. Records what landed or left, as events and in the org's audit log.
 */
export async function writeQueue(
  db: Db,
  orgId: string,
  actor: string,
  stored: LandingQueue,
  next: LandingQueue,
): Promise<LandingQueue | null> {
  const now = new Date().toISOString();
  const saved: LandingQueue = { ...next, version: stored.version + 1, updatedAt: now };
  const json = JSON.stringify(saved);
  const { changes } =
    stored.version === 0
      ? await db.run(
          `INSERT INTO landing_queues (repo_id, base_ref, version, json, updated_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (repo_id, base_ref) DO NOTHING`,
          saved.repoId,
          saved.baseRef,
          saved.version,
          json,
          now,
        )
      : await db.run(
          "UPDATE landing_queues SET version = ?, json = ?, updated_at = ? WHERE repo_id = ? AND base_ref = ? AND version = ?",
          saved.version,
          json,
          now,
          saved.repoId,
          saved.baseRef,
          stored.version,
        );
  if (changes === 0) return null;
  const left = newlyFinal(stored, saved);
  if (left.length) {
    await db.batch(
      left.map((e) => ({
        sql: `INSERT INTO landing_events (id, repo_id, base_ref, pr_number, head_sha, state, removed_because, attempts, at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          newId(),
          saved.repoId,
          saved.baseRef,
          e.pr,
          e.headSha,
          e.state,
          e.removedBecause ?? null,
          e.attempts,
          now,
        ],
      })),
    );
    await appendAuditMany(
      db,
      orgId,
      left.map((e) => ({
        type: e.state === "landed" ? ("queue.landed" as const) : ("queue.removed" as const),
        actor,
        data: {
          repoId: saved.repoId,
          baseRef: saved.baseRef,
          prNumber: e.pr,
          headSha: e.headSha,
          ...(e.removedBecause ? { removedBecause: e.removedBecause } : {}),
        },
      })),
    );
  }
  return saved;
}

/** Landed and removed pull requests since `since`, newest first. */
export async function listEvents(db: Db, repoId: string, since: string): Promise<LandingEvent[]> {
  const rows = await db.all<{
    pr_number: number;
    head_sha: string;
    state: string;
    removed_because: string | null;
    attempts: number;
    at: string;
  }>(
    `SELECT pr_number, head_sha, state, removed_because, attempts, at FROM landing_events
     WHERE repo_id = ? AND at >= ? ORDER BY at DESC, id LIMIT 500`,
    repoId,
    since,
  );
  return rows.map((r) =>
    LandingEventSchema.parse({
      pr: r.pr_number,
      headSha: r.head_sha,
      state: r.state,
      at: r.at,
      attempts: r.attempts,
      ...(r.removed_because ? { removedBecause: r.removed_because } : {}),
    }),
  );
}

/** A refused dashboard move: the HTTP status, an error code and words for the person who clicked. */
export interface Refusal {
  status: 404 | 409;
  code: string;
  message: string;
}

export type DashboardAction = "approve" | "land" | "remove";

/**
 * One dashboard click as a change to the queue: Approve (waiting_approval → queued, recording who), Land (a new entry
 * from the pull request's latest checks; it waits for approval when it needs a human or has no triage) or Remove
 * (→ removed, dequeued). Final entries stay after the live ones, newest first.
 */
export function dashboardMove(
  q: LandingQueue,
  action: DashboardAction,
  pr: number,
  ctx: { now: string; login?: string; checked?: { headSha: string; tier?: LandingEntry["tier"] } },
): LandingQueue | Refusal {
  const live = q.entries.filter((e) => !isFinal(e));
  const done = q.entries.filter(isFinal);
  const at = live.findIndex((e) => e.pr === pr);
  const current = live[at];
  const withEntries = (entries: LandingEntry[]): LandingQueue => ({ ...q, entries });
  if (action === "land") {
    if (current) return { status: 409, code: "already_queued", message: `#${pr} is already in the queue.` };
    if (!ctx.checked)
      return {
        status: 404,
        code: "not_checked",
        message: `Lanekeeper hasn't checked #${pr} yet. Add it once its checks have run.`,
      };
    if (live.length >= MAX_LIVE)
      return {
        status: 409,
        code: "queue_full",
        message: `The queue holds at most ${MAX_LIVE} pull requests.`,
      };
    const { headSha, tier } = ctx.checked;
    const entry: LandingEntry = {
      pr,
      headSha,
      state: tier === "contained" || tier === "coordinated" ? "queued" : "waiting_approval",
      via: "dashboard",
      ...(tier ? { tier } : {}),
      enqueuedAt: ctx.now,
      updatedAt: ctx.now,
      attempts: 0,
    };
    return withEntries([...live, entry, ...done].slice(0, MAX_QUEUE_ENTRIES));
  }
  if (!current) return { status: 404, code: "not_queued", message: `#${pr} isn't in the queue.` };
  if (action === "approve") {
    if (current.state !== "waiting_approval")
      return { status: 409, code: "not_waiting", message: `#${pr} isn't waiting for an approval.` };
    const approved: LandingEntry = {
      ...current,
      state: "queued",
      ...(ctx.login ? { approvedBy: ctx.login } : {}),
      updatedAt: ctx.now,
    };
    return withEntries(live.map((e, i) => (i === at ? approved : e)).concat(done));
  }
  const removed: LandingEntry = {
    ...current,
    state: "removed",
    removedBecause: "dequeued",
    updatedAt: ctx.now,
  };
  return withEntries([...live.filter((_, i) => i !== at), removed, ...done]);
}
