import { describe, expect, it } from "vitest";
import {
  applyBillingEvent,
  type Billing,
  effectivePlan,
  newOrgBilling,
  planAllows,
  type SubStatus,
} from "../src/billing/state.ts";

const T0 = "2026-03-01T00:00:00.000Z";
const day = (n: number) => new Date(Date.parse(T0) + n * 86_400_000).toISOString();
const sub = (status: SubStatus, at: string, plan: "team" | "enterprise" = "team") =>
  ({ kind: "subscription", occurredAt: at, status, plan, seats: 5, currentPeriodEnd: day(30) }) as const;

describe("subscription state", () => {
  it("gives a new org 14 days of Team, then Free", () => {
    const b = newOrgBilling(T0);
    expect(effectivePlan(b, day(13))).toBe("team");
    expect(effectivePlan(b, day(14))).toBe("free");
  });

  it("goes trialing → active → past_due (7 days of grace) → active", () => {
    let b: Billing = newOrgBilling(T0);
    b = applyBillingEvent(b, sub("active", day(10)));
    expect(b).toMatchObject({ status: "active", plan: "team", trialEndsAt: null, seats: 5 });
    expect(effectivePlan(b, day(40))).toBe("team");
    b = applyBillingEvent(b, { kind: "payment_failed", occurredAt: day(40) });
    expect(b.status).toBe("past_due");
    expect(effectivePlan(b, day(46))).toBe("team");
    expect(effectivePlan(b, day(47))).toBe("free");
    b = applyBillingEvent(b, { kind: "payment_succeeded", occurredAt: day(48) });
    expect(b).toMatchObject({ status: "active", graceUntil: null });
    expect(effectivePlan(b, day(48))).toBe("team");
  });

  it("keeps the first grace deadline when the provider repeats past_due", () => {
    let b = applyBillingEvent(newOrgBilling(T0), sub("past_due", day(20)));
    const first = b.graceUntil;
    b = applyBillingEvent(b, sub("past_due", day(22)));
    expect(b.graceUntil).toBe(first);
  });

  it("drops to Free on cancel and ignores events older than the last one", () => {
    let b = applyBillingEvent(newOrgBilling(T0), sub("active", day(1), "enterprise"));
    expect(effectivePlan(b, day(2))).toBe("enterprise");
    b = applyBillingEvent(b, sub("canceled", day(5)));
    expect(effectivePlan(b, day(5))).toBe("free");
    const late = applyBillingEvent(b, sub("active", day(3)));
    expect(late).toBe(b);
    expect(applyBillingEvent(b, { kind: "payment_failed", occurredAt: day(6) }).status).toBe("canceled");
    expect(effectivePlan(applyBillingEvent(b, sub("paused", day(7))), day(7))).toBe("free");
  });

  it("orders plans for feature gates", () => {
    expect(planAllows("enterprise", "team")).toBe(true);
    expect(planAllows("team", "enterprise")).toBe(false);
    expect(planAllows("free", "free")).toBe(true);
  });
});
