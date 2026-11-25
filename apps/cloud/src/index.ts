// Cloudflare Worker entry: the HTTP API, the daily seat sync, and the per-repository room Durable Object.
import { app } from "./app.ts";
import type { AppEnv } from "./auth.ts";
import { syncSeats } from "./seats.ts";

export { RepoRoom } from "./room-do.ts";

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledController, env: AppEnv, ctx: ExecutionContext) {
    ctx.waitUntil(syncSeats(env));
  },
} satisfies ExportedHandler<AppEnv>;
