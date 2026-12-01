import { describe, expect, it } from "vitest";
import {
  canTransition,
  LANDING_REMOVED_TEXT,
  LANDING_STATES,
  LandingEventSchema,
  type LandingQueue,
  LandingQueueSchema,
  landingFailureText,
  MAX_QUEUE_ENTRIES,
  RemovedBecauseSchema,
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
    const failure = { step: "test", exitCode: 1, with: [2] };
    expect(
      LandingQueueSchema.safeParse(
        queue([entry(3, "removed", { removedBecause: "failed_together", failure })]),
      ).success,
    ).toBe(true);
    // A failed combined run says which step failed, with which pull requests, in Lanekeeper's words only: raw build
    // output can contain code and stays in the GitHub comment.
    expect(
      LandingQueueSchema.safeParse(queue([entry(3, "removed", { removedBecause: "failed_together" })]))
        .success,
    ).toBe(false);
    expect(
      LandingQueueSchema.safeParse(queue([entry(3, "queued", { note: "AssertionError: x" })])).success,
    ).toBe(false);
    expect(LandingQueueSchema.safeParse(queue([entry(3, "removed")])).success).toBe(false);
    expect(
      LandingQueueSchema.safeParse(queue([entry(3, "queued", { removedBecause: "failed_together" })]))
        .success,
    ).toBe(false);
  });

  it("never lets a pull request that needs a human (or wasn't triaged) test, merge or land without an approval", () => {
    for (const state of ["testing", "merging", "landed"] as const) {
      expect(LandingQueueSchema.safeParse(queue([entry(3, state, { tier: "needs_human" })])).success).toBe(
        false,
      );
      expect(LandingQueueSchema.safeParse(queue([entry(3, state)])).success).toBe(false);
      const approved = entry(3, state, { tier: "needs_human", approvedBy: "octo-cat" });
      expect(LandingQueueSchema.safeParse(queue([approved])).success).toBe(true);
      expect(LandingQueueSchema.safeParse(queue([entry(3, state, { tier: "coordinated" })])).success).toBe(
        true,
      );
    }
    // Waiting is fine without one; that's what it waits for.
    const waiting = entry(3, "waiting_approval", { tier: "needs_human" });
    expect(LandingQueueSchema.safeParse(queue([waiting])).success).toBe(true);
  });

  it("admits only contained or coordinated pull requests automatically", () => {
    const ok = entry(3, "queued", { via: "auto", tier: "contained" });
    expect(LandingQueueSchema.safeParse(queue([ok])).success).toBe(true);
    const human = entry(3, "waiting_approval", { via: "auto", tier: "needs_human" });
    expect(LandingQueueSchema.safeParse(queue([human])).success).toBe(false);
    expect(LandingQueueSchema.safeParse(queue([entry(3, "queued", { via: "auto" })])).success).toBe(false);
  });

  it("takes a workflow run link and the planner's predecessors for the Landing view", () => {
    const runUrl = "https://github.com/acme/app/actions/runs/123456";
    const testing = entry(3, "testing", { tier: "contained", runUrl, after: [2] });
    expect(LandingQueueSchema.safeParse(queue([testing])).success).toBe(true);
    const foreign = entry(3, "queued", { runUrl: "https://evil.example/actions/runs/1" });
    expect(LandingQueueSchema.safeParse(queue([foreign])).success).toBe(false);
  });

  it("describes landed and removed pull requests as events", () => {
    const event = { pr: 3, headSha: "a".repeat(40), at: T, attempts: 1 };
    expect(LandingEventSchema.safeParse({ ...event, state: "landed" }).success).toBe(true);
    expect(LandingEventSchema.safeParse({ ...event, state: "queued" }).success).toBe(false);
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

describe("landing wording", () => {
  it("explains every removal reason as a sentence without a full stop, so details can follow", () => {
    for (const r of RemovedBecauseSchema.options) {
      expect(LANDING_REMOVED_TEXT[r].length).toBeGreaterThan(10);
      expect(LANDING_REMOVED_TEXT[r]).not.toMatch(/\.$/);
    }
  });

  it("says which step failed, what was ahead of it and the exit code, never any output", () => {
    expect(landingFailureText({ step: "build", exitCode: 1, with: [3] })).toBe(
      "build failed with #3 ahead of it (exit 1)",
    );
    expect(landingFailureText({ step: "test", exitCode: 2, with: [3, 8] })).toBe(
      "tests failed with #3, #8 ahead of it (exit 2)",
    );
    // The first pull request a run checks has nothing ahead of it; no exit code after a timeout or a failed start.
    expect(landingFailureText({ step: "test", exitCode: 1, with: [] })).toBe(
      "tests failed on the base branch as it is now (exit 1)",
    );
    expect(landingFailureText({ step: "build", with: [] })).toBe(
      "build failed on the base branch as it is now",
    );
    expect(landingFailureText({ step: "merge", with: [] })).toBe("didn't merge cleanly onto the base branch");
    expect(landingFailureText({ step: "merge", with: [4] })).toBe(
      "didn't merge cleanly onto the base branch with #4 ahead of it",
    );
  });
});
