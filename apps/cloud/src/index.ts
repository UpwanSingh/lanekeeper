// Cloudflare Worker entry: the HTTP API, the daily jobs (seat sync, audit archive and retention), and the
// per-repository room Durable Object.
import { app } from "./app.ts";
import { auditDaily } from "./audit.ts";
import type { AppEnv } from "./auth.ts";
import { d1 } from "./db.ts";
import { syncSeats } from "./seats.ts";

export { RepoRoom } from "./room-do.ts";

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledController, env: AppEnv, ctx: ExecutionContext) {
    ctx.waitUntil(syncSeats(env));
    ctx.waitUntil(auditDaily(d1(env.DB), env.AUDIT_ARCHIVE));
  },
} satisfies ExportedHandler<AppEnv>;
