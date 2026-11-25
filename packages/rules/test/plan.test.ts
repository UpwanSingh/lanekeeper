import type { Clash, RuleId, Severity } from "@lanekeeper/protocol";
import { describe, expect, it } from "vitest";
import { decide, planItemSize, planMerge } from "../src/index.ts";

function clash(
  rule: RuleId,
  lanes: [string, string],
  severity: Severity = "high",
  confidence = 0.95,
  id = `${rule}-${lanes.join("")}`,
): Clash {
  return {
    id,
    rule,
    severity,
    confidence,
    lanes,
    symbols: [],
    files: [],
    summary: `${rule} summary`,
    detail: "",
    suggestion: "do the thing",
    firstSeenAt: "t",
    lastSeenAt: "t",
    state: "open",
  };
}

describe("decide", () => {
  const high = clash("R2", ["A", "B"]);
  const warn = clash("R1", ["A", "B"], "warn", 0.9);

  it("allows when nothing involves the lane", () => {
    expect(decide("C", [high, warn], "warn")).toEqual({ kind: "allow" });
    expect(decide("C", [high], "block", { introduced: new Set([high.id]) })).toEqual({ kind: "allow" });
  });

  it("never denies in warn mode", () => {
    expect(decide("B", [high, warn], "warn", { introduced: new Set([high.id]) })).toEqual({
      kind: "warn",
      clashes: [high, warn],
    });
  });

  it("denies in block mode only for introduced high-confidence high clashes", () => {
    const d = decide("B", [high, warn], "block", { introduced: new Set([high.id]) });
    expect(d.kind).toBe("deny");
    if (d.kind === "deny") {
      expect(d.clashes).toEqual([high]);
      expect(d.reason).toContain("R2 summary");
      expect(d.reason).toContain("do the thing");
    }
    expect(decide("B", [high], "block").kind).toBe("warn");
    const shaky = clash("R2", ["A", "B"], "high", 0.85);
    expect(decide("B", [shaky], "block", { introduced: new Set([shaky.id]) }).kind).toBe("warn");
  });

  it("ignores acknowledged, suppressed and resolved clashes", () => {
    for (const state of ["acknowledged", "suppressed", "resolved"] as const) {
      expect(decide("B", [{ ...high, state }], "block", { introduced: new Set([high.id]) })).toEqual({
        kind: "allow",
      });
    }
  });
});

describe("planMerge", () => {
  it("sizes a lane by its changed symbols and files", () => {
    expect(planItemSize({ symbolChanges: [{} as never, {} as never], files: [{} as never] })).toBe(3);
  });

  const items = [
    { id: "A", size: 10, createdAt: "2026-11-25T09:00:00Z" },
    { id: "B", size: 3, createdAt: "2026-11-25T10:00:00Z" },
    { id: "C", size: 5, createdAt: "2026-11-25T08:00:00Z" },
  ];

  it("puts the lane that changes an API before the lane that uses it", () => {
    const plan = planMerge(items, [clash("R2", ["A", "B"])]);
    expect(plan.order.indexOf("A")).toBeLessThan(plan.order.indexOf("B"));
    expect(plan.edges).toContainEqual(expect.objectContaining({ before: "A", after: "B", clashId: "R2-AB" }));
    expect(plan.cycles).toEqual([]);
  });

  it("orders migration collisions by lane age", () => {
    const plan = planMerge(items, [clash("R7", ["B", "C"])]);
    expect(plan.edges).toContainEqual(expect.objectContaining({ before: "C", after: "B" }));
  });

  it("orders symmetric clashes smaller change first, then older", () => {
    const plan = planMerge(items, [clash("R1", ["A", "B"], "warn", 0.9)]);
    expect(plan.edges).toContainEqual(expect.objectContaining({ before: "B", after: "A" }));
    const tie = planMerge(
      [
        { id: "X", size: 4, createdAt: "2026-11-25T10:00:00Z" },
        { id: "Y", size: 4, createdAt: "2026-11-25T09:00:00Z" },
      ],
      [clash("R4", ["X", "Y"], "warn", 0.7)],
    );
    expect(tie.order).toEqual(["Y", "X"]);
  });

  it("lets a hard dependency win over a symmetric preference", () => {
    const plan = planMerge(items, [clash("R2", ["A", "B"]), clash("R1", ["A", "B"], "warn", 0.9)]);
    expect(plan.order.indexOf("A")).toBeLessThan(plan.order.indexOf("B"));
    expect(plan.edges.filter((e) => e.before === "B" && e.after === "A")).toEqual([]);
  });

  it("reports cycles and still returns every lane", () => {
    const plan = planMerge(items, [clash("R2", ["A", "B"]), clash("R3", ["B", "A"])]);
    expect(plan.cycles).toEqual([["A", "B"]]);
    expect([...plan.order].sort()).toEqual(["A", "B", "C"]);
    expect(plan.notes.join(" ")).toMatch(/cycle/i);
  });

  it("keeps independent lanes in a stable order and ignores clashes with unknown lanes", () => {
    const plan = planMerge(items, [clash("R2", ["A", "Z"])]);
    expect(plan.order).toEqual(["B", "C", "A"]);
    expect(plan.edges).toEqual([]);
  });

  it("ignores resolved and suppressed clashes", () => {
    const plan = planMerge(items, [{ ...clash("R2", ["A", "B"]), state: "resolved" }]);
    expect(plan.edges).toEqual([]);
  });
});
