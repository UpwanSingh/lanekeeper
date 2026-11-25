// Subscription state for an org (PLAN.md §22), as a pure function of provider events. Events can arrive out of
// order or twice; an older event never overwrites a newer state. Local tooling never depends on any of this:
// only Team/Enterprise service features are gated.

export type Plan = "free" | "team" | "enterprise";
export type SubStatus = "trialing" | "active" | "past_due" | "paused" | "canceled";

export const TRIAL_DAYS = 14;
export const GRACE_DAYS = 7;
const DAY = 86_400_000;

export interface Billing {
  plan: Plan;
  status: SubStatus | null;
  trialEndsAt: string | null;
  graceUntil: string | null;
  currentPeriodEnd: string | null;
  seats: number;
  lastEventAt: string | null;
}

/** What a provider tells us, already translated from its payload. */
export type BillingEvent =
  | {
      kind: "subscription";
      occurredAt: string;
      status: SubStatus;
      plan: Plan;
      seats: number;
      currentPeriodEnd: string | null;
    }
  | { kind: "payment_failed"; occurredAt: string }
  | { kind: "payment_succeeded"; occurredAt: string };

export function newOrgBilling(createdAt: string): Billing {
  return {
    plan: "team",
    status: "trialing",
    trialEndsAt: new Date(Date.parse(createdAt) + TRIAL_DAYS * DAY).toISOString(),
    graceUntil: null,
    currentPeriodEnd: null,
    seats: 0,
    lastEventAt: null,
  };
}

export function applyBillingEvent(b: Billing, e: BillingEvent): Billing {
  if (b.lastEventAt && e.occurredAt < b.lastEventAt) return b;
  const at = { lastEventAt: e.occurredAt };
  switch (e.kind) {
    case "subscription": {
      const graceUntil =
        e.status === "past_due"
          ? (b.graceUntil ?? new Date(Date.parse(e.occurredAt) + GRACE_DAYS * DAY).toISOString())
          : null;
      return {
        ...b,
        ...at,
        plan: e.status === "canceled" ? "free" : e.plan,
        status: e.status,
        seats: e.seats,
        currentPeriodEnd: e.currentPeriodEnd,
        graceUntil,
        // A paid subscription ends the trial.
        trialEndsAt: e.status === "trialing" ? b.trialEndsAt : null,
      };
    }
    case "payment_failed":
      return {
        ...b,
        ...at,
        status: b.status === "canceled" ? b.status : "past_due",
        graceUntil: b.graceUntil ?? new Date(Date.parse(e.occurredAt) + GRACE_DAYS * DAY).toISOString(),
      };
    case "payment_succeeded":
      return { ...b, ...at, status: b.status === "past_due" ? "active" : b.status, graceUntil: null };
  }
}

/** The plan whose features the org gets right now. */
export function effectivePlan(b: Billing, now: string): Plan {
  switch (b.status) {
    case "trialing":
      return b.trialEndsAt && now < b.trialEndsAt ? b.plan : "free";
    case "active":
      return b.plan;
    case "past_due":
      return b.graceUntil && now < b.graceUntil ? b.plan : "free";
    case "paused":
    case "canceled":
    case null:
      return "free";
  }
}

const RANK: Record<Plan, number> = { free: 0, team: 1, enterprise: 2 };

export function planAllows(plan: Plan, needs: Plan): boolean {
  return RANK[plan] >= RANK[needs];
}
