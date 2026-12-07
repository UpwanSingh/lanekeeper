// What each plan unlocks on the server (PLAN.md §22). Team: sync, the dashboard's history past 7 days, CI reports,
// the landing queue, the weekly report and Slack. Enterprise: org policy, the audit log's views and export, SSO,
// SCIM, verified domains, and team cost (usage and budgets). A refusal is 403 `plan_required` naming the plan, so
// the dashboard can say what to upgrade to.
import type { Context } from "hono";
import type { App, AppEnv } from "./auth.ts";
import { effectivePlan, type Plan, planAllows } from "./billing/state.ts";
import { type Db, d1 } from "./db.ts";
import { getBilling } from "./store.ts";

const PLAN_NAMES: Record<Plan, string> = { free: "Free", team: "Team", enterprise: "Enterprise" };

/** The org's plan now. A self-hosted server's orgs are Enterprise: its license limits seats, not features. */
export async function orgPlan(
  env: Pick<AppEnv, "SELF_HOSTED">,
  db: Db,
  orgId: string,
  now = new Date(),
): Promise<Plan> {
  if (env.SELF_HOSTED === "1") return "enterprise";
  return effectivePlan(await getBilling(db, orgId), now.toISOString());
}

export async function orgPlanAllows(
  env: Pick<AppEnv, "SELF_HOSTED">,
  db: Db,
  orgId: string,
  needs: Plan,
): Promise<boolean> {
  return planAllows(await orgPlan(env, db, orgId), needs);
}

/** A 403 `plan_required` when the org's plan is below `needs` ("Org policies need the Enterprise plan."); else null. */
export async function planRefusal(
  c: Context<App>,
  orgId: string,
  needs: "team" | "enterprise",
  what: string,
): Promise<Response | null> {
  if (await orgPlanAllows(c.env, d1(c.env.DB), orgId, needs)) return null;
  return planRequired(c, needs, `${what} the ${PLAN_NAMES[needs]} plan.`);
}

/** The 403 itself, for a route that words its own message. */
export function planRequired(c: Context<App>, needs: "team" | "enterprise", message: string): Response {
  return c.json({ error: { code: "plan_required", message, plan: needs } }, 403);
}
