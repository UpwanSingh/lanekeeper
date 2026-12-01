import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { aggregate, gateFailures, precision, recall } from "../src/metrics.ts";
import { compare, loadScenarios, type ReportedClash, runScenario } from "../src/runner.ts";

const dir = fileURLToPath(new URL("../scenarios", import.meta.url));
const r2 = (severity: "high" | "warn", symbols = ["ts:a#f"]): ReportedClash => ({
  rule: "R2",
  severity,
  symbols,
  lanes: ["a", "b"],
  summary: "",
});

describe("bench runner", () => {
  it("loads every scenario and validates ids against directories", () => {
    const all = loadScenarios(dir);
    expect(all.length).toBeGreaterThan(0);
    expect(new Set(all.map((s) => s.id)).size).toBe(all.length);
  });

  it("matches expected clashes by rule, severity, symbols and lanes", () => {
    const res = compare(
      [
        { rule: "R2", severity: "high", symbols: ["ts:a#f"], lanes: ["b", "a"] },
        { rule: "R1", severity: "warn" },
      ],
      [r2("high"), r2("warn")],
    );
    expect(res.matched).toHaveLength(1);
    expect(res.missing).toEqual([{ rule: "R1", severity: "warn" }]);
    expect(res.unexpected).toEqual([r2("warn")]);
  });

  it("computes precision, recall and gates", () => {
    const m = aggregate([
      {
        id: "x",
        lang: "ts",
        realistic: false,
        expected: [],
        reported: [],
        matched: [{ expected: { rule: "R2", severity: "high" }, reported: r2("high") }],
        missing: [],
        unexpected: [r2("warn")],
        triage: [],
        ms: 1,
      },
    ]);
    expect(precision(m.bySeverity.high)).toBe(1);
    expect(recall(m.bySeverity.high)).toBe(1);
    expect(precision(m.bySeverity.warn)).toBe(0);
    expect(gateFailures(m)).toEqual(["warn precision 0.000 < 0.85"]);
  });

  it("scores triage tiers and gates contained precision (PLAN-V3 F1)", () => {
    const lane = (expected: "contained" | "coordinated" | "needs_human", got: typeof expected | null) => ({
      lane: "a",
      expected,
      got,
    });
    const result = (triage: ReturnType<typeof lane>[]) => ({
      id: "t",
      lang: "ts",
      realistic: false,
      expected: [],
      reported: [],
      matched: [],
      missing: [],
      unexpected: [],
      triage,
      ms: 1,
    });
    const m = aggregate([
      result([
        lane("contained", "contained"),
        lane("needs_human", "contained"),
        lane("coordinated", "needs_human"),
      ]),
    ]);
    expect(m.triage.matrix.needs_human.contained).toBe(1);
    expect(m.triage.contained).toEqual({ tp: 1, fp: 1, fn: 0 });
    expect(gateFailures(m)).toEqual(["triage contained precision 0.500 < 0.99"]);
    // No labels, no triage gate.
    expect(gateFailures(aggregate([result([])]))).toEqual([]);
  });

  it("runs a scenario end to end through the engine", async () => {
    const [s] = loadScenarios(dir).filter((x) => x.id === "ts-r2-signature-break-001");
    const r = await runScenario(s!);
    expect(r.error).toBeUndefined();
    expect(r.missing).toEqual([]);
    expect(r.unexpected).toEqual([]);
  });
});
