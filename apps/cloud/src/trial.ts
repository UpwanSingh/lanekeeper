// The Team trial's last days: what Lanekeeper did for the org since the trial began (the weekly report's numbers over
// the whole trial, nothing estimated beyond its stated formula), and a Slack reminder 3 days and 1 day before the
// trial ends. An org that hasn't synced anything is told how to start instead of being shown zeros.
import type { AppEnv } from "./auth.ts";
import { type Db, d1 } from "./db.ts";
import { type WeeklyReport, weeklyReport } from "./report.ts";
import { notify, trialMessage } from "./slack.ts";
import { getBilling } from "./store.ts";

const DAY_MS = 86_400_000;

export interface TrialSummary {
  /** When the trial ends (ISO time). */
  endsAt: string;
  /** Whole days left, rounded up: 1 means it ends within a day. */
  daysLeft: number;
  /** The first day the report covers (the org's creation day). */
  since: string;
  report: WeeklyReport;
}

/** The org's running trial and what it did so far; null when it isn't on a trial (paid, ended, self-hosted). */
export async function trialSummary(
  env: Pick<AppEnv, "SELF_HOSTED">,
  db: Db,
  orgId: string,
  now = new Date(),
): Promise<TrialSummary | null> {
  // A self-hosted server's orgs are Enterprise by license (plans.ts): there is no trial to end.
  if (env.SELF_HOSTED === "1") return null;
  const billing = await getBilling(db, orgId);
  if (billing.status !== "trialing" || !billing.trialEndsAt || billing.trialEndsAt <= now.toISOString())
    return null;
  const org = await db.first<{ created_at: string }>("SELECT created_at FROM orgs WHERE id = ?", orgId);
  const since = (org?.created_at ?? now.toISOString()).slice(0, 10);
  const to = new Date(now.getTime() + DAY_MS).toISOString().slice(0, 10);
  return {
    endsAt: billing.trialEndsAt,
    daysLeft: Math.max(1, Math.ceil((Date.parse(billing.trialEndsAt) - now.getTime()) / DAY_MS)),
    since,
    report: await weeklyReport(db, orgId, { week: "trial", from: since, to }),
  };
}

/**
 * From the daily run: posts the trial reminder to each org with Slack connected whose trial ends within 3 days, once
 * at 3 days or fewer and once on the last day. Returns how many were posted.
 */
export async function trialReminders(env: AppEnv, now = new Date()): Promise<number> {
  if (env.SELF_HOSTED === "1") return 0;
  const db = d1(env.DB);
  const orgs = await db.all<{ id: string; slug: string }>(
    `SELECT o.id, o.slug FROM orgs o JOIN slack_installs s ON s.org_id = o.id
     WHERE s.channel_id IS NOT NULL AND o.trial_ends_at > ? AND o.trial_ends_at <= ?`,
    now.toISOString(),
    new Date(now.getTime() + 3 * DAY_MS).toISOString(),
  );
  let sent = 0;
  for (const org of orgs) {
    try {
      const summary = await trialSummary(env, db, org.id, now);
      if (!summary) continue;
      const mark = summary.daysLeft <= 1 ? 1 : 3;
      const message = trialMessage(summary, {
        subscribe: `${env.APP_URL}/${org.slug}/settings#billing`,
        start: `${env.APP_URL}/${org.slug}/repos`,
      });
      // One post per mark: a second daily run (or a retry) on the same day is a no-op once it went out.
      if (await notify(env, org.id, "digest", `trial:${org.id}:${mark}`, message)) sent++;
    } catch (err) {
      console.error(`trial: org ${org.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return sent;
}
