import type { Claim, Hunk, LaneChangeSet, SymbolChange } from "@lanekeeper/protocol";
import { clashId, DEFAULT_CONFIG } from "@lanekeeper/protocol";
import { describe, expect, it } from "vitest";
import { detectClashes, rulesConfigFrom } from "../src/index.ts";

const cfg = rulesConfigFrom(DEFAULT_CONFIG);
const NOW = "2026-03-01T00:00:00.000Z";

function cs(laneId: string, parts: Partial<LaneChangeSet> = {}): LaneChangeSet {
  return {
    laneId,
    baseCommit: "base",
    computedAt: NOW,
    files: [],
    symbolChanges: [],
    referencesAdded: [],
    special: [],
    ...parts,
  };
}

const hunk = (oldStart: number, oldLines = 0): Hunk => ({ oldStart, oldLines, newStart: 1, newLines: 0 });
const r5Id = (claim: Claim, editor: string) => clashId("R5", [claim.laneId, editor], [claim.id]);

function rng(seed: number) {
  let s = seed;
  return (n: number) => {
    // mulberry32
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

const ms = (fn: () => void) => {
  const t = performance.now();
  fn();
  return performance.now() - t;
};

describe("detection cost", () => {
  it("compares two files of 24,000 interleaved hunks in linear time (it took 3 s before)", () => {
    const hunks = (n: number, off: number) => Array.from({ length: n }, (_, i) => hunk(2 * i + off));
    const pair = (n: number) => [hunks(n, 0), hunks(n, 1)] as const;
    // Fresh file records each run: merged spans are cached per record, and the sweep is what's measured.
    const lanes = ([ha, hb]: ReturnType<typeof pair>) => [
      cs("A", { files: [{ path: "a.ts", status: "M", hunks: ha }] }),
      cs("B", { files: [{ path: "a.ts", status: "M", hunks: hb }] }),
    ];
    const big = pair(24_000);
    const [a] = lanes(big);
    expect(detectClashes(lanes(big), [], cfg, { now: NOW })).toEqual([]);
    // Eight times the hunks may cost about eight times as long; a quadratic sweep costs sixty-four. Only detection is
    // timed (the fresh records are built outside the clock, so their allocation and GC don't count), per run over
    // batches of at least 60 ms, small and big sizes taking turns, best of five each: a busy stretch of the runner
    // can't land on one size only, the way it did with untimed setup inside the batches.
    const batch = (n: number) => {
      const input = pair(n);
      let spent = 0;
      let runs = 0;
      while (spent < 60) {
        const fresh = lanes(input);
        const t = performance.now();
        detectClashes(fresh, [], cfg, { now: NOW });
        spent += performance.now() - t;
        runs++;
      }
      return spent / runs;
    };
    let small = Number.POSITIVE_INFINITY;
    let large = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 5; round++) {
      small = Math.min(small, batch(3_000));
      large = Math.min(large, batch(24_000));
    }
    expect(large / small).toBeLessThan(24);
    // A change to the last line the other lane inserts after is still found.
    const touching = cs("C", { files: [{ path: "a.ts", status: "M", hunks: [hunk(47_998, 1)] }] });
    expect(detectClashes([a!, touching], [], cfg, { now: NOW }).map((c) => c.rule)).toEqual(["R4"]);
  });

  it("finds overlapping hunks exactly as a pairwise comparison does", () => {
    const pick = rng(3);
    const span = (h: Hunk) =>
      h.oldLines === 0
        ? [h.oldStart + 0.5, h.oldStart + 0.5]
        : [h.oldStart - 0.5, h.oldStart + h.oldLines - 0.5];
    const random = () => Array.from({ length: pick(6) }, () => hunk(1 + pick(40), pick(4)));
    for (let n = 0; n < 2000; n++) {
      const ha = random();
      const hb = random();
      const expected = ha.some((x) =>
        hb.some((y) => {
          const [a0, a1] = span(x) as [number, number];
          const [b0, b1] = span(y) as [number, number];
          return a0 <= b1 && b0 <= a1;
        }),
      );
      const found = detectClashes(
        [
          cs("A", { files: [{ path: "f.ts", status: "M", hunks: ha }] }),
          cs("B", { files: [{ path: "f.ts", status: "M", hunks: hb }] }),
        ],
        [],
        cfg,
        { now: NOW },
      );
      expect([ha, hb, found.length > 0]).toEqual([ha, hb, expected]);
    }
  });

  it("compares one large lane with 199 others quickly when only that lane changed", () => {
    const big = cs("L000", {
      files: Array.from({ length: 10_000 }, (_, i) => ({
        path: `src/f${i}.ts`,
        status: "M" as const,
        hunks: [hunk(i)],
      })),
      symbolChanges: Array.from(
        { length: 5_000 },
        (_, i): SymbolChange => ({
          laneId: "L000",
          symbolId: `ts:src/f${i}.ts#fn${i}`,
          kind: "function",
          changeType: "signature_changed",
          exported: true,
          before: { signatureHash: "s0", bodyHash: "b0" },
          after: { signatureHash: "s1", bodyHash: "b1" },
        }),
      ),
    });
    const others = Array.from({ length: 199 }, (_, i) =>
      cs(`L${String(i + 1).padStart(3, "0")}`, {
        files: [{ path: `src/other${i}.ts`, status: "M", hunks: [hunk(1)] }],
      }),
    );
    const only = { lanes: new Set(["L000"]) };
    detectClashes([big, ...others], [], cfg, { now: NOW, only }); // builds each lane's index once
    expect(ms(() => detectClashes([big, ...others], [], cfg, { now: NOW, only }))).toBeLessThan(100);
  });
});

describe("partial recomputes", () => {
  it("returns exactly the clashes a full run finds for the lanes and claims in scope", () => {
    const pick = rng(11);
    const lanes = ["A", "B", "C", "D", "E"];
    const symbols = ["ts:src/a.ts#login", "ts:src/a.ts#logout", "ts:src/b.ts#Cls", "py:x.py#run"];
    const types = ["signature_changed", "body_changed", "removed", "renamed", "added"] as const;
    for (let round = 0; round < 150; round++) {
      const sets = lanes.map((id) =>
        cs(id, {
          files: Array.from({ length: pick(4) }, () => ({
            path: ["src/a.ts", "src/b.ts", "x.py", "db/1.sql"][pick(4)]!,
            status: (["M", "A", "D"] as const)[pick(3)]!,
            hunks: [hunk(1 + pick(10), pick(3))],
          })),
          symbolChanges: Array.from(
            { length: pick(4) },
            (): SymbolChange => ({
              laneId: id,
              symbolId: symbols[pick(symbols.length)]!,
              kind: pick(2) ? "function" : "class",
              changeType: types[pick(types.length)]!,
              exported: true,
              after: { signatureHash: `s${pick(3)}`, bodyHash: `b${pick(3)}` },
            }),
          ),
          referencesAdded: Array.from({ length: pick(3) }, () => {
            const target = symbols[pick(symbols.length)]!;
            return {
              laneId: id,
              fromSymbolId: null,
              file: "src/use.ts",
              line: 1 + pick(9),
              targetName: target.slice(target.indexOf("#") + 1),
              ...(pick(2) ? { resolved: target } : {}),
              confidence: 0.9,
            };
          }),
          special: Array.from({ length: pick(3) }, () => ({
            kind: "migration" as const,
            file: `db/${pick(3)}.sql`,
            seq: String(pick(3)),
            seqType: pick(2) ? ("timestamp" as const) : ("number" as const),
            tables: ["users", "orders"].slice(0, 1 + pick(2)),
          })),
        }),
      );
      const claims: Claim[] = Array.from({ length: pick(4) }, (_, i) => ({
        id: `c${i}`,
        laneId: lanes[pick(lanes.length)]!,
        target: pick(2)
          ? { type: "path", glob: ["src/**", "*.py", "db/*"][pick(3)]! }
          : { type: "symbol", symbolId: symbols[pick(4)]! },
        intent: "work",
        mode: pick(2) ? "soft" : "exclusive",
        createdAt: NOW,
        expiresAt: "2026-03-02T00:00:00.000Z",
      }));
      const full = detectClashes(sets, claims, cfg, { now: NOW });
      const scope = new Set(lanes.filter(() => pick(3) === 0));
      const claimLanes = new Set(lanes.filter(() => pick(3) === 0));
      const claimIds = new Set(claims.filter(() => pick(3) === 0).map((c) => c.id));
      const part = detectClashes(sets, claims, cfg, {
        now: NOW,
        only: { lanes: scope, claimLanes, claims: claimIds },
      });
      // A pair is in scope with either lane; an R5 clash (lanes: claimer, editor) with its editor, its claim, or
      // its claimer's claims.
      const ofClaim = new Map(
        claims.map((c) => [c.id, full.filter((x) => x.rule === "R5" && x.id === r5Id(c, x.lanes[1]))]),
      );
      const expected = full.filter((c) =>
        c.rule === "R5"
          ? scope.has(c.lanes[1]) ||
            claimLanes.has(c.lanes[0]) ||
            [...claimIds].some((id) => ofClaim.get(id)?.includes(c))
          : scope.has(c.lanes[0]) || scope.has(c.lanes[1]),
      );
      expect(part).toEqual(expected);
    }
  });
});

describe("bounded output", () => {
  it("reports at most maxPerPair clashes per rule for one lane pair", () => {
    const files = Array.from({ length: 100 }, (_, i) => ({
      path: `f/${i}.ts`,
      status: "A" as const,
      hunks: [],
    }));
    const sets = [cs("A", { files }), cs("B", { files })];
    expect(detectClashes(sets, [], cfg, { now: NOW })).toHaveLength(100);
    expect(detectClashes(sets, [], cfg, { now: NOW, maxPerPair: 20 })).toHaveLength(20);
  });

  it("lists at most maxListed files and uses in a clash", () => {
    const files = Array.from({ length: 100 }, (_, i) => ({
      path: `src/${i}.ts`,
      status: "M" as const,
      hunks: [],
    }));
    const claim: Claim = {
      id: "c1",
      laneId: "A",
      target: { type: "path", glob: "src/**" },
      intent: "refactor",
      mode: "soft",
      createdAt: NOW,
      expiresAt: "2026-03-02T00:00:00.000Z",
    };
    const [r5] = detectClashes([cs("A"), cs("B", { files })], [claim], cfg, { now: NOW, maxListed: 20 });
    expect(r5?.files).toHaveLength(20);
    expect(r5?.detail).toContain("and 80 more");
    const uses = Array.from({ length: 50 }, (_, i) => ({
      laneId: "B",
      fromSymbolId: null,
      file: `src/u${i}.ts`,
      line: 1,
      targetName: "login",
      resolved: "ts:src/a.ts#login",
      confidence: 0.95,
    }));
    const change: SymbolChange = {
      laneId: "A",
      symbolId: "ts:src/a.ts#login",
      kind: "function",
      changeType: "signature_changed",
      exported: true,
      after: { signatureHash: "s1", bodyHash: "b1" },
    };
    const [r2] = detectClashes(
      [cs("A", { symbolChanges: [change] }), cs("B", { referencesAdded: uses })],
      [],
      cfg,
      {
        now: NOW,
        maxListed: 20,
      },
    );
    expect(r2?.locations).toHaveLength(21);
    expect(r2?.detail).toContain("and 30 more");
  });
});
