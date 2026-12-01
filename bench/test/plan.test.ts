import type { ClaimTarget, LanePlan } from "@lanekeeper/protocol";
import { describe, expect, it } from "vitest";
import { aggregate, gateFailures, renderReport } from "../src/metrics.ts";
import { scorePlan } from "../src/plan.ts";
import type { ScenarioResult } from "../src/runner.ts";

const sym = (symbolId: string): ClaimTarget => ({ type: "symbol", symbolId });
const path = (glob: string): ClaimTarget => ({ type: "path", glob });
const mention = { kind: "mention" as const, quote: "x" };

function plan(a: ClaimTarget[], b: ClaimTarget[], overlap: boolean): LanePlan {
  return {
    version: 1,
    baseCommit: "f4436e1",
    createdAt: "2026-12-01T10:00:00.000Z",
    usedModel: false,
    tasks: [
      { id: "a", title: "a", footprint: a.map((target) => ({ target, evidence: [mention] })), claims: [] },
      { id: "b", title: "b", footprint: b.map((target) => ({ target, evidence: [mention] })), claims: [] },
    ],
    overlaps: overlap ? [{ tasks: ["a", "b"], targets: [a[0]!], severity: "warn", suggested: false }] : [],
    waves: [["a", "b"]],
    unknown: [],
  };
}

describe("scorePlan", () => {
  it("counts a predicted symbol as a hit only when that symbol changed, and a path when that file changed", () => {
    const s = scorePlan(
      plan([sym("ts:src/auth.ts#login"), path("src/report.ts")], [sym("ts:src/x.ts#f")], false),
      {
        a: [sym("ts:src/auth.ts#logout"), path("src/auth.ts"), path("src/report.ts")],
        b: [sym("ts:src/x.ts#f"), path("src/x.ts")],
      },
    );
    // login's file changed, but login didn't: not a hit.
    expect(s.predicted).toBe(3);
    expect(s.hits).toBe(2);
  });

  it("says whether the lanes really share a changed file or symbol, and whether the plan said so", () => {
    const shared = { a: [path("src/auth.ts")], b: [path("src/auth.ts")] };
    expect(scorePlan(plan([path("src/auth.ts")], [path("src/auth.ts")], true), shared).overlap).toEqual({
      predicted: true,
      actual: true,
      strict: true,
    });
    const apart = { a: [path("src/a.ts")], b: [path("src/b.ts")] };
    expect(scorePlan(plan([path("src/a.ts")], [path("src/b.ts")], false), apart).overlap).toEqual({
      predicted: false,
      actual: false,
      strict: false,
    });
    // A labelled clash between lanes that share nothing (one uses what the other changes) is an overlap too.
    expect(scorePlan(plan([path("src/a.ts")], [path("src/b.ts")], true), apart, true).overlap).toEqual({
      predicted: true,
      actual: true,
      strict: false,
    });
    // A symbol in one lane and its file in the other: they share the file.
    const mixed = { a: [sym("ts:src/auth.ts#login"), path("src/auth.ts")], b: [path("src/auth.ts")] };
    expect(scorePlan(plan([], [], false), mixed).overlap.actual).toBe(true);
  });
});

describe("plan metrics", () => {
  const result = (plan: ScenarioResult["plan"]): ScenarioResult => ({
    id: "p",
    lang: "ts",
    realistic: true,
    expected: [],
    reported: [],
    matched: [],
    missing: [],
    unexpected: [],
    triage: [],
    ms: 1,
    ...(plan ? { plan } : {}),
  });

  it("aggregates footprint and overlap precision and gates overlap precision (PLAN-V3 F4, ADR 0034)", () => {
    const results = [
      result({ predicted: 4, hits: 3, unknown: 0, overlap: { predicted: true, actual: true, strict: true } }),
      result({
        predicted: 2,
        hits: 1,
        unknown: 1,
        overlap: { predicted: true, actual: false, strict: false },
      }),
      result({
        predicted: 1,
        hits: 1,
        unknown: 0,
        overlap: { predicted: false, actual: true, strict: true },
      }),
      result({
        predicted: 1,
        hits: 1,
        unknown: 0,
        overlap: { predicted: true, actual: true, strict: false },
      }),
      result(undefined),
    ];
    const m = aggregate(results);
    expect(m.plan).toEqual({
      scored: 4,
      predicted: 8,
      hits: 6,
      unknown: 1,
      overlaps: { tp: 2, fp: 1, fn: 1 },
      strict: { tp: 1, fp: 2, fn: 1 },
    });
    expect(gateFailures(m)).toEqual(["plan overlap precision 0.667 < 0.8"]);
    const report = renderReport(m, results, "2026-12-01");
    expect(report).toContain("Plan overlap precision 66.7% (gate 80.0%)");
    expect(report).toContain("against shared changes only, precision is 33.3%");
  });

  it("doesn't gate when no plan was scored or no overlap was predicted", () => {
    expect(gateFailures(aggregate([result(undefined)]))).toEqual([]);
    expect(
      gateFailures(
        aggregate([
          result({
            predicted: 1,
            hits: 0,
            unknown: 0,
            overlap: { predicted: false, actual: true, strict: true },
          }),
        ]),
      ),
    ).toEqual([]);
  });
});
