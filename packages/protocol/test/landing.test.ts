import { describe, expect, it } from "vitest";
import {
  canTransition,
  LANDING_STATES,
  type LandingQueue,
  LandingQueueSchema,
  MAX_QUEUE_ENTRIES,
} from "../src/landing.ts";

const T = "2026-12-01T00:00:00.000Z";
const entry = (pr: number, state: LandingQueue["entries"][number]["state"], extra = {}) => ({
  pr,
  headSha: String(pr).padStart(40, "a"),
  state,
  via: "label" as const,
  enqueuedAt: T,
  updatedAt: T,
  attempts: 0,
  ...extra,
});
const queue = (entries: unknown[], extra = {}): unknown => ({
  repoId: "r1",
  baseRef: "main",
  version: 3,
  updatedAt: T,
  entries,
  ...extra,
});

describe("landing queue (PLAN-V3 F2)", () => {
  it("accepts a queue in planner order with one entry under test", () => {
    const q = LandingQueueSchema.parse(
      queue([entry(3, "testing", { tier: "coordinated" }), entry(7, "queued", { tier: "contained" })]),
    );
    expect(q.entries.map((e) => e.pr)).toEqual([3, 7]);
  });

  it("refuses two entries for one pull request, more than one under test or merging, and oversize queues", () => {
    expect(LandingQueueSchema.safeParse(queue([entry(3, "queued"), entry(3, "queued")])).success).toBe(false);
    expect(LandingQueueSchema.safeParse(queue([entry(3, "testing"), entry(4, "merging")])).success).toBe(
      false,
    );
    const many = Array.from({ length: MAX_QUEUE_ENTRIES + 1 }, (_, i) => entry(i + 1, "queued"));
    expect(LandingQueueSchema.safeParse(queue(many)).success).toBe(false);
  });

  it("says why a pull request left the queue, and only for entries that left", () => {
    expect(
      LandingQueueSchema.safeParse(queue([entry(3, "removed", { removedBecause: "failed_together" })]))
        .success,
    ).toBe(true);
    expect(LandingQueueSchema.safeParse(queue([entry(3, "removed")])).success).toBe(false);
    expect(
      LandingQueueSchema.safeParse(queue([entry(3, "queued", { removedBecause: "failed_together" })]))
        .success,
    ).toBe(false);
  });

  it("allows only the documented moves between states", () => {
    expect(canTransition("queued", "testing")).toBe(true);
    expect(canTransition("testing", "merging")).toBe(true);
    expect(canTransition("merging", "landed")).toBe(true);
    expect(canTransition("testing", "removed")).toBe(true);
    expect(canTransition("waiting_approval", "queued")).toBe(true);
    // A new head commit sends a pull request back to the end of the line, from any live state.
    for (const s of ["testing", "merging", "waiting_approval"] as const)
      expect(canTransition(s, "queued")).toBe(true);
    // Landed and removed are final: a removed pull request comes back as a new entry.
    for (const s of LANDING_STATES) {
      expect(canTransition("landed", s)).toBe(false);
      expect(canTransition("removed", s)).toBe(false);
    }
    expect(canTransition("queued", "landed")).toBe(false);
    expect(canTransition("queued", "merging")).toBe(false);
  });
});
