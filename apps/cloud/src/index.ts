// Cloudflare Worker entry: the HTTP API, the scheduled jobs (seat sync daily, the Slack digest on Mondays, trial
// reminders; audit archive and retention in bounded batches every 15 minutes), and the per-repository room Durable
// Object.
import { app } from "./app.ts";
import { auditDaily } from "./audit.ts";
import type { AppEnv } from "./auth.ts";
import { d1 } from "./db.ts";
import { weeklyDigests } from "./digest.ts";
import { syncSeats } from "./seats.ts";
import { trialReminders } from "./trial.ts";

export { RepoRoom } from "./room-do.ts";

// The once-a-day cron (wrangler.jsonc `triggers`); the other only continues the audit batches. Not exported: every
// export of the Worker entry must be a handler.
const DAILY_CRON = "17 3 * * *";

export default {
  fetch: app.fetch,
  async scheduled(event: ScheduledController, env: AppEnv, ctx: ExecutionContext) {
    if (event.cron === DAILY_CRON) {
      ctx.waitUntil(syncSeats(env));
      ctx.waitUntil(weeklyDigests(env));
      ctx.waitUntil(trialReminders(env));
    }
    ctx.waitUntil(auditDaily(d1(env.DB), env.AUDIT_ARCHIVE, new Date(), undefined, env));
  },
} satisfies ExportedHandler<AppEnv>;
