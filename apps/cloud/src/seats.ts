// Daily: report each paid org's active developers (this month) to the billing provider as its seat count.
import type { AppEnv } from "./auth.ts";
import { paddle } from "./billing/paddle.ts";
import { d1 } from "./db.ts";
import { activeDevCount, activeSubscriptions, setSeats } from "./store.ts";

export async function syncSeats(env: AppEnv, now = new Date()): Promise<number> {
  // No default API URL (see billingProvider in app.ts): without one, billing isn't configured.
  if (!env.PADDLE_API_KEY || !env.PADDLE_API_URL) return 0;
  const provider = paddle({
    apiUrl: env.PADDLE_API_URL,
    apiKey: env.PADDLE_API_KEY,
    webhookSecret: env.PADDLE_WEBHOOK_SECRET ?? "",
    prices: { teamMonth: env.PADDLE_PRICE_TEAM_MONTH, teamYear: env.PADDLE_PRICE_TEAM_YEAR },
  });
  const db = d1(env.DB);
  let updated = 0;
  for (const s of await activeSubscriptions(db)) {
    const seats = Math.max(1, await activeDevCount(db, s.org_id, now.toISOString().slice(0, 7)));
    if (seats === s.seats) continue;
    try {
      await provider.reportSeats(s.provider_sub_id, s.price_id, seats);
      await setSeats(db, s.org_id, seats);
      updated++;
    } catch (err) {
      console.error(`seats: org ${s.org_id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return updated;
}
