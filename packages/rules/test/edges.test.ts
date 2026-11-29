import type { Claim, Clash, LaneChangeSet, SymbolChange } from "@lanekeeper/protocol";
import { DEFAULT_CONFIG } from "@lanekeeper/protocol";
import { describe, expect, it } from "vitest";
import {
  claimTargetsOverlap,
  detectClashes,
  matchesGlob,
  pairKey,
  planMerge,
  rulesConfigFrom,
} from "../src/index.ts";

const cfg = rulesConfigFrom(DEFAULT_CONFIG);
const BASE = "b".repeat(40);

function cs(laneId: string, parts: Partial<LaneChangeSet> = {}): LaneChangeSet {
  return {
    laneId,
    baseCommit: BASE,
    computedAt: "t",
    files: [],
    symbolChanges: [],
    referencesAdded: [],
    special: [],
    ...parts,
  };
}

function sig(
  laneId: string,
  symbolId: string,
  after = "s1",
  extra: Partial<SymbolChange> = {},
): SymbolChange {
  return {
    laneId,
    symbolId,
    kind: "function",
    changeType: "signature_changed",
    exported: true,
    before: { signatureHash: "s0", bodyHash: "b0" },
    after: { signatureHash: after, bodyHash: "b1" },
    ...extra,
  };
}

describe("symbol names in messages", () => {
  it("uses the member name for methods and keeps private members and odd ids whole", () => {
    const method = "ts:src/a.ts#AuthService.login";
    const priv = "ts:src/a.ts#AuthService.#token";
    const odd = "not-a-symbol-id";
    const sets = [
      cs("A", { symbolChanges: [sig("A", method), sig("A", priv), sig("A", odd)] }),
      cs("B", {
        referencesAdded: [
          {
            laneId: "B",
            fromSymbolId: null,
            file: "x.ts",
            line: 1,
            targetName: "login",
            resolved: method,
            confidence: 0.95,
          },
          {
            laneId: "B",
            fromSymbolId: null,
            file: "x.ts",
            line: 2,
            targetName: "#token",
            resolved: priv,
            confidence: 0.95,
          },
          {
            laneId: "B",
            fromSymbolId: null,
            file: "x.ts",
            line: 3,
            targetName: "odd",
            resolved: odd,
            confidence: 0.95,
          },
        ],
      }),
    ];
    const summaries = detectClashes(sets, [], cfg, { now: "t" }).map((c) => c.summary);
    expect(summaries.some((s) => s.startsWith("login's signature"))).toBe(true);
    expect(summaries.some((s) => s.startsWith("AuthService.#token's signature"))).toBe(true);
    expect(summaries.some((s) => s.startsWith("not-a-symbol-id's signature"))).toBe(true);
  });

  it("points at the changed definition's line when the range is known", () => {
    const id = "ts:src/a.ts#f";
    const c = detectClashes(
      [
        cs("A", { symbolChanges: [sig("A", id, "s1", { range: { startLine: 7, endLine: 9 } })] }),
        cs("B", {
          referencesAdded: [
            {
              laneId: "B",
              fromSymbolId: null,
              file: "b.ts",
              line: 3,
              targetName: "f",
              resolved: id,
              confidence: 0.95,
            },
          ],
        }),
      ],
      [],
      cfg,
    )[0]!;
    expect(c.locations?.[0]).toEqual({ laneId: "A", file: "src/a.ts", line: 7 });
  });
});

describe("dedupe and ordering", () => {
  it("reports one R2 when both lanes change and call the same function", () => {
    const id = "ts:src/a.ts#f";
    const ref = (lane: string) => ({
      laneId: lane,
      fromSymbolId: null,
      file: "c.ts",
      line: 1,
      targetName: "f",
      resolved: id,
      confidence: 0.95,
    });
    const clashes = detectClashes(
      [
        cs("A", { symbolChanges: [sig("A", id, "s1")], referencesAdded: [ref("A")] }),
        cs("B", { symbolChanges: [sig("B", id, "s2")], referencesAdded: [ref("B")] }),
      ],
      [],
      cfg,
    );
    expect(clashes.filter((c) => c.rule === "R2")).toHaveLength(1);
    expect(clashes.map((c) => c.rule).sort()).toEqual(["R1", "R2"]);
  });

  it("sorts by severity, then confidence, then rule number, then id", () => {
    const sets = [
      cs("A", {
        special: [
          { kind: "lockfile", file: "pnpm-lock.yaml" },
          { kind: "lockfile", file: "yarn.lock" },
          {
            kind: "dependency",
            file: "package.json",
            ecosystem: "npm",
            name: "react",
            before: "18",
            after: "19",
          },
          { kind: "route", file: "a.ts", method: "GET", path: "/x" },
          { kind: "migration", file: "db/migrations/0001_a.sql", seq: "0001", seqType: "number", tables: [] },
        ],
        files: [
          { path: "a.ts", status: "M", hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 }] },
        ],
      }),
      cs("B", {
        special: [
          { kind: "lockfile", file: "pnpm-lock.yaml" },
          { kind: "lockfile", file: "yarn.lock" },
          { kind: "dependency", file: "package.json", ecosystem: "npm", name: "react", before: "18" },
          { kind: "route", file: "b.ts", method: "GET", path: "/x" },
          { kind: "migration", file: "db/migrations/0001_b.sql", seq: "0001", seqType: "number", tables: [] },
        ],
        files: [
          { path: "a.ts", status: "M", hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 }] },
        ],
      }),
    ];
    const clashes = detectClashes(sets, [], cfg);
    expect(clashes.map((c) => `${c.rule}:${c.severity}:${c.confidence}`)).toEqual([
      "R7:high:0.95",
      "R8:warn:0.9",
      "R8:warn:0.9",
      "R8:warn:0.9",
      "R9:warn:0.85",
      "R4:warn:0.7",
    ]);
    const lockIds = clashes
      .filter((c) => c.files[0]?.endsWith("lock") || c.files[0]?.endsWith(".yaml"))
      .map((c) => c.id);
    expect(lockIds).toEqual([...lockIds].sort());
    expect(clashes.find((c) => c.summary.includes("react"))?.summary).toContain("removed");
  });

  it("builds the same pair key in either order", () => {
    expect(pairKey("b", "a")).toBe(pairKey("a", "b"));
  });

  it("defaults the clock and lane labels", () => {
    const id = "ts:src/a.ts#f";
    const [c] = detectClashes(
      [
        cs("A", { symbolChanges: [{ ...sig("A", id), changeType: "body_changed" }] }),
        cs("B", {
          symbolChanges: [
            {
              ...sig("B", id, "s0"),
              changeType: "body_changed",
              after: { signatureHash: "s0", bodyHash: "b9" },
            },
          ],
        }),
      ],
      [],
      cfg,
    );
    expect(Date.parse(c!.firstSeenAt)).not.toBeNaN();
    expect(c!.summary).toContain("Lanes A and B");
  });
});

describe("file status overlap", () => {
  const f = (status: "A" | "M" | "D", oldStart = 1) => ({
    path: "x.ts",
    status,
    hunks: [{ oldStart, oldLines: 1, newStart: oldStart, newLines: 1 }],
  });
  it("treats a delete against any edit and two adds of one path as overlapping", () => {
    expect(
      detectClashes([cs("A", { files: [f("D")] }), cs("B", { files: [f("M", 90)] })], [], cfg),
    ).toHaveLength(1);
    expect(
      detectClashes([cs("A", { files: [f("M", 90)] }), cs("B", { files: [f("D")] })], [], cfg),
    ).toHaveLength(1);
    expect(
      detectClashes([cs("A", { files: [f("A")] }), cs("B", { files: [f("A", 50)] })], [], cfg),
    ).toHaveLength(1);
    expect(detectClashes([cs("A", { files: [f("A")] }), cs("B", { files: [f("M", 50)] })], [], cfg)).toEqual(
      [],
    );
  });
});

describe("special scopes", () => {
  it("scopes routes to workspace packages", () => {
    const route = (file: string) => ({ kind: "route" as const, file, method: "GET", path: "/health" });
    expect(
      detectClashes(
        [
          cs("A", { special: [route("apps/api/src/a.ts")] }),
          cs("B", { special: [route("apps/web/src/b.ts")] }),
        ],
        [],
        cfg,
      ),
    ).toEqual([]);
    expect(
      detectClashes(
        [
          cs("A", { special: [route("apps/api/src/a.ts")] }),
          cs("B", { special: [route("apps/api/src/b.ts")] }),
        ],
        [],
        cfg,
      ),
    ).toHaveLength(1);
  });

  it("only flags lockfiles both lanes touch", () => {
    expect(
      detectClashes(
        [
          cs("A", { special: [{ kind: "lockfile", file: "pnpm-lock.yaml" }] }),
          cs("B", { special: [{ kind: "lockfile", file: "yarn.lock" }] }),
        ],
        [],
        cfg,
      ),
    ).toEqual([]);
  });
});

describe("claims", () => {
  const claim = (target: Claim["target"]): Claim => ({
    id: "c",
    laneId: "A",
    target,
    intent: "x",
    mode: "soft",
    createdAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2999-01-01T00:00:00.000Z",
  });
  it("ignores symbol claims the other lane doesn't touch", () => {
    expect(
      detectClashes(
        [cs("B", { symbolChanges: [sig("B", "ts:a.ts#g")] })],
        [claim({ type: "symbol", symbolId: "ts:a.ts#f" })],
        cfg,
      ),
    ).toEqual([]);
  });
  it("matches a renamed file by its old path", () => {
    const set = cs("B", {
      files: [{ path: "src/other/x.ts", oldPath: "src/auth/x.ts", status: "R", hunks: [] }],
    });
    expect(detectClashes([set], [claim({ type: "path", glob: "src/auth/**" })], cfg)[0]?.files).toEqual([
      "src/other/x.ts",
    ]);
  });
});

describe("globs outside segment boundaries", () => {
  it("lets ** inside a segment match across slashes", () => {
    expect(matchesGlob("abc/def", "a**")).toBe(true);
    expect(matchesGlob("anything/at/all", "**")).toBe(true);
  });
});

describe("planner tie-breaks", () => {
  const clash = (rule: Clash["rule"], lanes: [string, string], id = `${rule}${lanes.join("")}`): Clash => ({
    id,
    rule,
    severity: "warn",
    confidence: 0.9,
    lanes,
    symbols: [],
    files: [],
    summary: "s",
    detail: "",
    suggestion: "",
    firstSeenAt: "t",
    lastSeenAt: "t",
    state: "open",
  });

  it("breaks equal size and age by id and orients soft edges either way", () => {
    const same = [
      { id: "Y", size: 1, createdAt: "t" },
      { id: "X", size: 1, createdAt: "t" },
    ];
    expect(planMerge(same, []).order).toEqual(["X", "Y"]);
    const plan = planMerge(
      [
        { id: "P", size: 9, createdAt: "2026-01-02" },
        { id: "Q", size: 1, createdAt: "2026-01-01" },
      ],
      [clash("R1", ["P", "Q"])],
    );
    expect(plan.edges[0]).toMatchObject({ before: "Q", after: "P" });
    const newer = planMerge(
      [
        { id: "P", size: 1, createdAt: "2026-01-02" },
        { id: "Q", size: 1, createdAt: "2026-01-01" },
      ],
      [clash("R4", ["P", "Q"])],
    );
    expect(newer.order).toEqual(["Q", "P"]);
  });

  it("orders R7 by age whichever lane comes first in the clash", () => {
    const items = [
      { id: "old", size: 5, createdAt: "2026-01-01" },
      { id: "new", size: 1, createdAt: "2026-01-02" },
    ];
    expect(planMerge(items, [clash("R7", ["new", "old"])]).order).toEqual(["old", "new"]);
    expect(planMerge(items, [clash("R7", ["old", "new"])]).order).toEqual(["old", "new"]);
  });

  it("keeps one edge per lane pair and skips soft edges that would close a longer cycle", () => {
    const items = [
      { id: "A", size: 3, createdAt: "1" },
      { id: "B", size: 2, createdAt: "1" },
      { id: "C", size: 1, createdAt: "1" },
      { id: "D", size: 4, createdAt: "1" },
    ];
    const plan = planMerge(items, [
      clash("R2", ["A", "B"]),
      clash("R2", ["A", "B"], "dup"),
      clash("R3", ["B", "C"]),
      clash("R6", ["A", "D"]),
      clash("R6", ["D", "C"]),
      clash("R1", ["C", "A"]),
    ]);
    expect(plan.edges.filter((e) => e.before === "A" && e.after === "B")).toHaveLength(1);
    expect(plan.edges.some((e) => e.before === "C" && e.after === "A")).toBe(false);
    expect(plan.order).toEqual(["A", "B", "D", "C"]);
  });
});

describe("more planner and dependency edges", () => {
  const clash = (rule: Clash["rule"], lanes: [string, string]): Clash => ({
    id: `${rule}${lanes.join("")}`,
    rule,
    severity: "high",
    confidence: 0.95,
    lanes,
    symbols: [],
    files: [],
    summary: "s",
    detail: "",
    suggestion: "",
    firstSeenAt: "t",
    lastSeenAt: "t",
    state: "open",
  });

  it("orders equal-size lanes oldest first", () => {
    const items = [
      { id: "m", size: 1, createdAt: "2026-01-02" },
      { id: "o", size: 1, createdAt: "2026-01-01" },
      { id: "n", size: 1, createdAt: "2026-01-03" },
    ];
    expect(planMerge(items, []).order).toEqual(["o", "m", "n"]);
  });

  it("walks shared descendants once when checking for cycles", () => {
    const items = ["A", "B", "C", "D"].map((id, i) => ({ id, size: 4 - i, createdAt: "t" }));
    const plan = planMerge(items, [
      clash("R2", ["A", "B"]),
      clash("R2", ["A", "C"]),
      clash("R2", ["B", "D"]),
      clash("R2", ["C", "D"]),
      { ...clash("R1", ["D", "A"]), severity: "warn" },
    ]);
    expect(plan.cycles).toEqual([]);
    expect(plan.order[0]).toBe("A");
  });

  it("adds a soft edge after exploring a diamond that never reaches back", () => {
    const items = ["A", "B", "C", "D", "E"].map((id) => ({ id, size: id === "E" ? 1 : 5, createdAt: "t" }));
    const plan = planMerge(items, [
      clash("R2", ["A", "B"]),
      clash("R2", ["A", "C"]),
      clash("R2", ["B", "D"]),
      clash("R2", ["C", "D"]),
      { ...clash("R1", ["A", "E"]), severity: "warn" },
    ]);
    expect(plan.edges).toContainEqual(expect.objectContaining({ before: "E", after: "A" }));
    expect(plan.order).toEqual(["E", "A", "B", "C", "D"]);
  });

  it("reports only the cycle when other lanes wait behind it", () => {
    const items = ["A", "B", "C"].map((id) => ({ id, size: 1, createdAt: "t" }));
    const plan = planMerge(items, [
      clash("R2", ["A", "B"]),
      clash("R2", ["B", "A"]),
      clash("R2", ["B", "C"]),
      clash("R3", ["A", "C"]),
    ]);
    expect(plan.cycles).toEqual([["A", "B"]]);
    expect(plan.order).toHaveLength(3);
  });

  it("describes a dependency removed in the first lane", () => {
    const dep = (after?: string) => ({
      kind: "dependency" as const,
      file: "package.json",
      ecosystem: "npm" as const,
      name: "left-pad",
      before: "1.0.0",
      ...(after ? { after } : {}),
    });
    const [c] = detectClashes([cs("A", { special: [dep()] }), cs("B", { special: [dep("1.3.0")] })], [], cfg);
    expect(c!.summary).toContain("removed in A vs 1.3.0 in B");
  });
});

describe("review regressions", () => {
  const id = "ts:src/a.ts#handler";
  const ref = (extra: Record<string, unknown> = {}) => ({
    laneId: "B",
    fromSymbolId: null,
    file: "b.ts",
    line: 2,
    targetName: "handler",
    resolved: id,
    confidence: 0.95,
    ...extra,
  });

  it("treats a non-call use as compatible when the new arity accepts every old call", () => {
    const widened = sig("A", id, "s1", { arityBefore: { min: 1, max: 1 }, arityAfter: { min: 1, max: 2 } });
    const [c] = detectClashes(
      [cs("A", { symbolChanges: [widened] }), cs("B", { referencesAdded: [ref({ usage: "identifier" })] })],
      [],
      cfg,
    );
    expect(c).toMatchObject({ rule: "R2", severity: "warn" });
    const narrowed = sig("A", id, "s1", { arityBefore: { min: 1, max: 2 }, arityAfter: { min: 2, max: 2 } });
    const [d] = detectClashes(
      [cs("A", { symbolChanges: [narrowed] }), cs("B", { referencesAdded: [ref({ usage: "identifier" })] })],
      [],
      cfg,
    );
    expect(d?.severity).toBe("high");
    const variadicBefore = sig("A", id, "s1", {
      arityBefore: { min: 0, max: null },
      arityAfter: { min: 0, max: 3 },
    });
    const [e] = detectClashes(
      [
        cs("A", { symbolChanges: [variadicBefore] }),
        cs("B", { referencesAdded: [ref({ usage: "identifier" })] }),
      ],
      [],
      cfg,
    );
    expect(e?.severity).toBe("high");
  });

  it("does not report two lanes deleting the same file, or an insertion next to an untouched line", () => {
    const del = {
      path: "legacy.ts",
      status: "D" as const,
      hunks: [{ oldStart: 1, oldLines: 5, newStart: 0, newLines: 0 }],
    };
    expect(detectClashes([cs("A", { files: [del] }), cs("B", { files: [del] })], [], cfg)).toEqual([]);
    const insertAfter10 = {
      path: "x.ts",
      status: "M" as const,
      hunks: [{ oldStart: 10, oldLines: 0, newStart: 11, newLines: 2 }],
    };
    const edit = (line: number) => ({
      path: "x.ts",
      status: "M" as const,
      hunks: [{ oldStart: line, oldLines: 1, newStart: line, newLines: 1 }],
    });
    expect(
      detectClashes([cs("A", { files: [insertAfter10] }), cs("B", { files: [edit(9)] })], [], cfg),
    ).toEqual([]);
    expect(
      detectClashes([cs("A", { files: [insertAfter10] }), cs("B", { files: [edit(10)] })], [], cfg),
    ).toHaveLength(1);
    expect(
      detectClashes([cs("A", { files: [insertAfter10] }), cs("B", { files: [edit(11)] })], [], cfg),
    ).toHaveLength(1);
    const insertAfter11 = {
      path: "x.ts",
      status: "M" as const,
      hunks: [{ oldStart: 11, oldLines: 0, newStart: 12, newLines: 1 }],
    };
    expect(
      detectClashes([cs("A", { files: [insertAfter10] }), cs("B", { files: [insertAfter11] })], [], cfg),
    ).toEqual([]);
  });

  it("lapses an acknowledged overlap when the overlapping hunks change", () => {
    const f = (n: number) => ({
      path: "x.ts",
      status: "M" as const,
      hunks: [{ oldStart: 5, oldLines: n, newStart: 5, newLines: n }],
    });
    const first = detectClashes([cs("A", { files: [f(1)] }), cs("B", { files: [f(1)] })], [], cfg).map(
      (c) => ({ ...c, state: "acknowledged" as const }),
    );
    const again = detectClashes([cs("A", { files: [f(2)] }), cs("B", { files: [f(1)] })], [], cfg, {
      previous: first,
    });
    expect(again[0]?.state).toBe("open");
  });

  it("keeps hard dependencies for lanes waiting behind a cycle", () => {
    const clash = (rule: Clash["rule"], lanes: [string, string]): Clash => ({
      id: `${rule}${lanes.join("")}`,
      rule,
      severity: "high",
      confidence: 0.95,
      lanes,
      symbols: [],
      files: [],
      summary: "s",
      detail: "",
      suggestion: "",
      firstSeenAt: "t",
      lastSeenAt: "t",
      state: "open",
    });
    const items = [
      { id: "A", size: 5, createdAt: "1" },
      { id: "B", size: 5, createdAt: "1" },
      { id: "C", size: 1, createdAt: "1" },
    ];
    const plan = planMerge(items, [
      clash("R2", ["A", "B"]),
      clash("R2", ["B", "A"]),
      clash("R2", ["B", "C"]),
    ]);
    expect(plan.cycles).toEqual([["A", "B"]]);
    expect(plan.order.indexOf("C")).toBe(2);
  });

  it("only treats commas as alternation inside braces and keeps unbalanced braces literal", () => {
    expect(matchesGlob("docs/a,b.md", "docs/a,b.md")).toBe(true);
    expect(matchesGlob("docs/abc.md", "docs/a,b.md")).toBe(false);
    expect(matchesGlob("src/{legacy/x.ts", "src/{legacy/*")).toBe(true);
    expect(matchesGlob("src/a}.ts", "src/a}.ts")).toBe(true);
  });

  it("applies rule-scoped suppressions only to the listed rules", () => {
    const login = "ts:src/a.ts#login";
    const a = sig("A", login, "s1", { suppressedRules: ["R2"] });
    const b = sig("B", login, "s2");
    const withRef = cs("B", {
      symbolChanges: [b],
      referencesAdded: [{ ...ref(), resolved: login, targetName: "login" }],
    });
    const rulesSeen = detectClashes([cs("A", { symbolChanges: [a] }), withRef], [], cfg).map((c) => c.rule);
    expect(rulesSeen).toContain("R1");
    expect(rulesSeen).not.toContain("R2");
    const all = sig("A", login, "s1", { suppressedRules: ["*"] });
    expect(detectClashes([cs("A", { symbolChanges: [all] }), withRef], [], cfg)).toEqual([]);
    const ignoredRef = cs("B", {
      referencesAdded: [{ ...ref(), resolved: login, targetName: "login", suppressedRules: ["R2"] }],
    });
    expect(detectClashes([cs("A", { symbolChanges: [sig("A", login)] }), ignoredRef], [], cfg)).toEqual([]);
  });
});

describe("claimTargetsOverlap", () => {
  it("compares symbols, globs and mixed targets", () => {
    const sym = (symbolId: string) => ({ type: "symbol" as const, symbolId });
    const glob = (g: string) => ({ type: "path" as const, glob: g });
    expect(claimTargetsOverlap(sym("ts:a.ts#f"), sym("ts:a.ts#f"))).toBe(true);
    expect(claimTargetsOverlap(sym("ts:a.ts#f"), sym("ts:a.ts#g"))).toBe(false);
    expect(claimTargetsOverlap(glob("src/auth/**"), glob("src/auth/**"))).toBe(true);
    expect(claimTargetsOverlap(glob("src/**"), glob("src/auth/*.ts"))).toBe(true);
    expect(claimTargetsOverlap(glob("src/auth/*.ts"), glob("src/**"))).toBe(true);
    expect(claimTargetsOverlap(glob("src/auth*"), glob("src/auth*/x"))).toBe(true);
    expect(claimTargetsOverlap(glob("src/a/**"), glob("lib/**"))).toBe(false);
    expect(claimTargetsOverlap(sym("ts:src/auth.ts#login"), glob("src/auth*"))).toBe(true);
    expect(claimTargetsOverlap(glob("lib/**"), sym("ts:src/auth.ts#login"))).toBe(false);
    expect(claimTargetsOverlap(glob("notes/**"), sym("ts:notes/%231.ts#x"))).toBe(true);
    expect(claimTargetsOverlap(glob("x/**"), sym("garbage"))).toBe(false);
  });

  it("treats a recursive glob with a file filter as covering every glob under its directory", () => {
    const glob = (g: string) => ({ type: "path" as const, glob: g });
    // Neither stem is a .ts file, yet both can hold src/api/x.ts: two exclusive holders must not both be granted.
    expect(claimTargetsOverlap(glob("src/**/*.ts"), glob("src/api/*.ts"))).toBe(true);
    expect(claimTargetsOverlap(glob("src/api/*.ts"), glob("src/**/*.ts"))).toBe(true);
    expect(claimTargetsOverlap(glob("**/*.test.ts"), glob("lib/x/*.ts"))).toBe(true);
    expect(claimTargetsOverlap(glob("src/au*/**/*.ts"), glob("src/auth/api/*.ts"))).toBe(true);
    // Sibling directories, and a one-level glob that can't reach deeper, stay apart.
    expect(claimTargetsOverlap(glob("src/a/**"), glob("src/b/**"))).toBe(false);
    expect(claimTargetsOverlap(glob("src/a/**/*.ts"), glob("src/ab/*.ts"))).toBe(false);
    expect(claimTargetsOverlap(glob("src/*.ts"), glob("src/api/*.ts"))).toBe(false);
    // A literal path is matched exactly, not over-approximated.
    expect(claimTargetsOverlap(glob("src/**/*.md"), glob("src/api/x.ts"))).toBe(false);
    expect(claimTargetsOverlap(glob("src/**/*.ts"), glob("src/api/x.ts"))).toBe(true);
  });
});

describe("keyword arguments", () => {
  const id = "py:app/sms.py#send_sms";
  const change = (keywords: string[] | null | undefined) =>
    sig("A", id, "s1", {
      arityBefore: { min: 1, max: 2, keywords: ["phone_number", "body"] },
      arityAfter: keywords === undefined ? { min: 1, max: 2 } : { min: 1, max: 2, keywords },
    });
  const call = (keywords?: string[]) =>
    cs("B", {
      referencesAdded: [
        {
          laneId: "B",
          fromSymbolId: null,
          file: "b.py",
          line: 1,
          targetName: "send_sms",
          resolved: id,
          confidence: 0.95,
          argCount: 1,
          ...(keywords ? { keywords } : {}),
        },
      ],
    });

  it("is high when a new call passes a keyword the new signature no longer accepts", () => {
    expect(
      detectClashes(
        [cs("A", { symbolChanges: [change(["to", "body"])] }), call(["phone_number"])],
        [],
        cfg,
      )[0]?.severity,
    ).toBe("high");
  });

  it("stays warn when every keyword is still accepted, or the function takes **kwargs, or names are unknown", () => {
    expect(
      detectClashes(
        [cs("A", { symbolChanges: [change(["phone_number", "body", "sender"])] }), call(["phone_number"])],
        [],
        cfg,
      )[0]?.severity,
    ).toBe("warn");
    expect(
      detectClashes([cs("A", { symbolChanges: [change(null)] }), call(["phone_number"])], [], cfg)[0]
        ?.severity,
    ).toBe("warn");
    expect(
      detectClashes([cs("A", { symbolChanges: [change(undefined)] }), call(["phone_number"])], [], cfg)[0]
        ?.severity,
    ).toBe("warn");
    expect(
      detectClashes([cs("A", { symbolChanges: [change(["to", "body"])] }), call()], [], cfg)[0]?.severity,
    ).toBe("warn");
  });
});

describe("constructor calls", () => {
  const cls = "py:m.py#Err";
  const change = (after: { min: number; max: number | null; keywords?: string[] | null } | undefined) =>
    sig("A", cls, "s1", {
      kind: "class",
      ...(after
        ? { arityBefore: { min: 2, max: 2, keywords: ["argument_name", "default"] }, arityAfter: after }
        : {}),
    });
  const use = (usage: "call" | "type", keywords?: string[]) =>
    cs("B", {
      referencesAdded: [
        {
          laneId: "B",
          fromSymbolId: null,
          file: "b.py",
          line: 1,
          targetName: "Err",
          resolved: cls,
          confidence: 0.95,
          usage,
          argCount: 2,
          ...(keywords ? { keywords } : {}),
        },
      ],
    });

  it("is R2 high when a new constructor call no longer fits", () => {
    const changed = {
      ...change({ min: 2, max: 2, keywords: ["param_name", "default"] }),
      signatureText: "class Err(Exception)",
    };
    const [c] = detectClashes(
      [cs("A", { symbolChanges: [changed] }), use("call", ["argument_name", "default"])],
      [],
      cfg,
    );
    expect(c).toMatchObject({ rule: "R2", severity: "high" });
    expect(c?.detail).toContain("constructor of py:m.py#Err: class Err(Exception)");
    const [plain] = detectClashes(
      [
        cs("A", { symbolChanges: [change({ min: 2, max: 2, keywords: ["param_name", "default"] })] }),
        use("call", ["argument_name", "default"]),
      ],
      [],
      cfg,
    );
    expect(plain?.detail).toContain("constructor of py:m.py#Err. Lane B");
  });

  it("stays R6 warn for fitting calls, type uses and unknown constructors", () => {
    expect(
      detectClashes(
        [
          cs("A", {
            symbolChanges: [change({ min: 2, max: 3, keywords: ["argument_name", "default", "x"] })],
          }),
          use("call", ["argument_name", "default"]),
        ],
        [],
        cfg,
      )[0],
    ).toMatchObject({ rule: "R6" });
    expect(
      detectClashes(
        [
          cs("A", { symbolChanges: [change({ min: 2, max: 2, keywords: ["param_name", "default"] })] }),
          use("type"),
        ],
        [],
        cfg,
      )[0],
    ).toMatchObject({ rule: "R6" });
    // A call that didn't fit the old constructor either isn't broken by lane A.
    expect(
      detectClashes(
        [
          cs("A", { symbolChanges: [change({ min: 2, max: 2, keywords: ["param_name", "default"] })] }),
          use("call", ["nonsense", "default"]),
        ],
        [],
        cfg,
      )[0],
    ).toMatchObject({ rule: "R6" });
    expect(
      detectClashes(
        [cs("A", { symbolChanges: [change(undefined)] }), use("call", ["argument_name"])],
        [],
        cfg,
      )[0],
    ).toMatchObject({ rule: "R6" });
  });
});
