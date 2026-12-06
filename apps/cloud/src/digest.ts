// The weekly Slack digest (M19): on Mondays the daily run sends every org with Slack connected and the Team plan
// last week's team report (digestMessage), once per org and week.
import type { AppEnv } from "./auth.ts";
import { effectivePlan, planAllows } from "./billing/state.ts";
import { d1 } from "./db.ts";
import { isoWeek, weeklyReport } from "./report.ts";
import { digestMessage, notify } from "./slack.ts";
import { getBilling } from "./store.ts";

/** Sends last week's digests when `now` is a Monday (UTC); returns how many were posted. */
export async function weeklyDigests(env: AppEnv, now = new Date()): Promise<number> {
  if (now.getUTCDay() !== 1) return 0;
  const db = d1(env.DB);
  const range = isoWeek(undefined, now);
  const orgs = await db.all<{ id: string; slug: string }>(
    "SELECT o.id, o.slug FROM orgs o JOIN slack_installs s ON s.org_id = o.id WHERE s.channel_id IS NOT NULL",
  );
  let sent = 0;
  for (const org of orgs) {
    try {
      if (!planAllows(effectivePlan(await getBilling(db, org.id), now.toISOString()), "team")) continue;
      const message = digestMessage(
        await weeklyReport(db, org.id, range),
        `${env.APP_URL}/${org.slug}/report?week=${range.week}`,
      );
      // The key makes a second run on the same Monday (or a retried one) a no-op once the post went out.
      if (message && (await notify(env, org.id, "digest", `digest:${org.id}:${range.week}`, message))) sent++;
    } catch (err) {
      console.error(`digest: org ${org.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return sent;
}
