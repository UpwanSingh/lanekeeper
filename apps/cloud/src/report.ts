// The weekly team report (M19, PLAN-V3 F5): what Lanekeeper did for a team in one ISO week, from what the team service
// already stores (clash history, the landing queue's events, CI reports). The hours-saved estimate is shown with its
// formula and inputs, so nobody has to take the number on trust. Repairs run in the customer's CI and only comment on
// the pull request; the service doesn't record them, so the report leaves them out rather than guessing.
import type { Db } from "./db.ts";

/** Minutes a high clash costs when it's found after merging instead of before (a broken main, a revert, a fix). */
export const MINUTES_PER_HIGH_CLASH = 30;
/** Minutes a person spends landing a pull request by hand (rebase, wait for CI, merge, watch main). */
export const MINUTES_PER_LANDING = 10;

const DAY_MS = 86_400_000;

/** An ISO week (`2026-W49`, Monday to Monday, UTC); without one, the last full week before `now`. */
export function isoWeek(week: string | undefined, now: Date): { week: string; from: string; to: string } {
  const monday = (d: Date) => {
    const day = (d.getUTCDay() + 6) % 7; // Monday = 0
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day));
  };
  let start: Date;
  if (week) {
    const [, y, w] = /^(\d{4})-W(\d{2})$/.exec(week)!;
    // Week 1 is the week with the year's first Thursday, so it contains January 4.
    start = new Date(monday(new Date(Date.UTC(Number(y), 0, 4))).getTime() + (Number(w) - 1) * 7 * DAY_MS);
  } else start = new Date(monday(now).getTime() - 7 * DAY_MS);
  const thursday = new Date(start.getTime() + 3 * DAY_MS);
  const year = thursday.getUTCFullYear();
  const firstMonday = monday(new Date(Date.UTC(year, 0, 4)));
  const n = Math.round((start.getTime() - firstMonday.getTime()) / (7 * DAY_MS)) + 1;
  return {
    week: `${year}-W${String(n).padStart(2, "0")}`,
    from: start.toISOString().slice(0, 10),
    to: new Date(start.getTime() + 7 * DAY_MS).toISOString().slice(0, 10),
  };
}

const REMOVED = ["failed_together", "conflicts", "dequeued", "closed", "rejected"] as const;

export interface WeeklyReport {
  week: string;
  from: string;
  to: string;
  clashes: { caught: number; high: number; resolved: number };
  landing: { landed: number; removed: number; removedBecause: Record<(typeof REMOVED)[number], number> };
  /** Pull requests whose latest check ran this week, and how many of those found a break. */
  checks: { prsChecked: number; breaks: number };
  hoursSaved: {
    hours: number;
    formula: string;
    inputs: { highClashes: number; minutesPerHighClash: number; landed: number; minutesPerLanding: number };
  };
  repos: { repoId: string; displayName: string; caught: number; landed: number }[];
}

/** The org's report for one week (`from` inclusive, `to` exclusive, ISO dates). */
export async function weeklyReport(
  db: Db,
  orgId: string,
  range: { week: string; from: string; to: string },
): Promise<WeeklyReport> {
  const between = [range.from, range.to] as const;
  const [repos, clashes, resolved, events, checks] = await Promise.all([
    db.all<{ id: string; display_name: string }>(
      "SELECT id, display_name FROM repos WHERE org_id = ? ORDER BY display_name",
      orgId,
    ),
    db.all<{ repo_id: string; severity: string; n: number }>(
      `SELECT repo_id, severity, COUNT(*) AS n FROM clash_history
       WHERE repo_id IN (SELECT id FROM repos WHERE org_id = ?) AND opened_at >= ? AND opened_at < ?
       GROUP BY repo_id, severity`,
      orgId,
      ...between,
    ),
    db.first<{ n: number }>(
      `SELECT COUNT(*) AS n FROM clash_history
       WHERE repo_id IN (SELECT id FROM repos WHERE org_id = ?) AND resolved_at >= ? AND resolved_at < ?`,
      orgId,
      ...between,
    ),
    db.all<{ repo_id: string; state: string; removed_because: string | null; n: number }>(
      `SELECT repo_id, state, removed_because, COUNT(*) AS n FROM landing_events
       WHERE repo_id IN (SELECT id FROM repos WHERE org_id = ?) AND at >= ? AND at < ?
       GROUP BY repo_id, state, removed_because`,
      orgId,
      ...between,
    ),
    db.all<{ verdict: string; n: number }>(
      `SELECT verdict, COUNT(*) AS n FROM ci_reports
       WHERE repo_id IN (SELECT id FROM repos WHERE org_id = ?) AND created_at >= ? AND created_at < ?
       GROUP BY verdict`,
      orgId,
      ...between,
    ),
  ]);
  const sum = <T>(rows: T[], n: (r: T) => number) => rows.reduce((a, r) => a + n(r), 0);
  const high = sum(clashes, (r) => (r.severity === "high" ? r.n : 0));
  const landed = sum(events, (r) => (r.state === "landed" ? r.n : 0));
  const removedBecause = Object.fromEntries(
    REMOVED.map((k) => [k, 0]),
  ) as WeeklyReport["landing"]["removedBecause"];
  for (const e of events)
    if (e.state === "removed" && e.removed_because && e.removed_because in removedBecause)
      removedBecause[e.removed_because as keyof typeof removedBecause] += e.n;
  const minutes = high * MINUTES_PER_HIGH_CLASH + landed * MINUTES_PER_LANDING;
  return {
    ...range,
    clashes: { caught: sum(clashes, (r) => r.n), high, resolved: resolved?.n ?? 0 },
    landing: { landed, removed: sum(events, (r) => (r.state === "removed" ? r.n : 0)), removedBecause },
    checks: {
      prsChecked: sum(checks, (r) => r.n),
      breaks: sum(checks, (r) => (r.verdict === "breaks" ? r.n : 0)),
    },
    hoursSaved: {
      hours: Math.round((minutes / 60) * 10) / 10,
      formula: `high clashes × ${MINUTES_PER_HIGH_CLASH} min + landings × ${MINUTES_PER_LANDING} min`,
      inputs: {
        highClashes: high,
        minutesPerHighClash: MINUTES_PER_HIGH_CLASH,
        landed,
        minutesPerLanding: MINUTES_PER_LANDING,
      },
    },
    repos: repos.map((r) => ({
      repoId: r.id,
      displayName: r.display_name,
      caught: sum(clashes, (c) => (c.repo_id === r.id ? c.n : 0)),
      landed: sum(events, (e) => (e.repo_id === r.id && e.state === "landed" ? e.n : 0)),
    })),
  };
}
