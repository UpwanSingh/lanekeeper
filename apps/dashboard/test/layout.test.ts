import type { RoomState } from "@lanekeeper/protocol";
import { describe, expect, it } from "vitest";
import { sameDeps } from "../src/data.ts";
import { layoutDag } from "../src/viz/dag.ts";
import { stackDays } from "../src/viz/history.ts";
import { areaOf, layoutLaneMap } from "../src/viz/lanemap.ts";

const t = "2026-11-25T10:00:00.000Z";
const lane = (id: string, label: string, status = "active") =>
  ({
    id,
    machineId: "m",
    label,
    branch: label,
    baseRef: "origin/main",
    baseCommit: "b",
    headCommit: "h",
    owner: { login: "sam" },
    agents: [],
    lastActivityAt: t,
    status,
  }) as RoomState["lanes"][number];
const cs = (laneId: string, files: string[]) =>
  ({
    laneId,
    baseCommit: "b",
    computedAt: t,
    files: files.map((path) => ({ path, status: "M", hunks: [] })),
    symbolChanges: [],
    referencesAdded: [],
    special: [],
  }) as unknown as RoomState["changeSets"][number];

describe("areaOf", () => {
  it("cuts a path to a directory depth, keeping the file at depth 0", () => {
    expect(areaOf("src/auth/login.ts", 0)).toBe("src/auth/login.ts");
    expect(areaOf("src/auth/login.ts", 1)).toBe("src/");
    expect(areaOf("src/auth/login.ts", 2)).toBe("src/auth/");
    expect(areaOf("README.md", 1)).toBe("README.md");
  });
});

describe("layoutLaneMap", () => {
  it("puts lanes in rows, touched files in columns, and clashes between the two rows at the shared file", () => {
    const state: RoomState = {
      lanes: [lane("B", "berlin"), lane("A", "moscow"), lane("C", "lima", "stale")],
      changeSets: [
        cs("A", ["src/auth.ts"]),
        cs("B", ["src/report.ts", "src/auth.ts"]),
        cs("C", ["db/x.sql"]),
      ],
      claims: [
        {
          id: "k",
          laneId: "A",
          target: { type: "path", glob: "src/auth.ts" },
          intent: "refactor login",
          mode: "exclusive",
          createdAt: t,
          expiresAt: t,
        },
      ],
      clashes: [
        {
          id: "c1",
          rule: "R2",
          severity: "high",
          confidence: 0.9,
          lanes: ["A", "B"],
          symbols: [],
          files: ["src/auth.ts", "src/report.ts"],
          summary: "s",
          detail: "d",
          suggestion: "x",
          firstSeenAt: t,
          lastSeenAt: t,
          state: "open",
        },
      ],
    };
    const map = layoutLaneMap(state);
    expect(map.rows.map((r) => r.lane.label)).toEqual(["berlin", "moscow", "lima"]);
    expect(map.columns).toEqual(["db/x.sql", "src/auth.ts", "src/report.ts"]);
    expect(map.rows[0]!.touched).toEqual([1, 2]);
    expect(map.rows[1]!.claims).toEqual([{ col: 1, claim: state.claims[0] }]);
    expect(map.connectors).toEqual([{ clash: state.clashes[0], col: 1, from: 0, to: 1 }]);
  });

  it("groups files into directories when there are too many columns", () => {
    const files = Array.from({ length: 30 }, (_, i) => `pkg${i % 3}/src/f${i}.ts`);
    const map = layoutLaneMap(
      { lanes: [lane("A", "a")], changeSets: [cs("A", files)], claims: [], clashes: [] },
      16,
    );
    // The deepest level that fits: pkgN/src/ (3 areas), not the files (30).
    expect(map.columns).toEqual(["pkg0/src/", "pkg1/src/", "pkg2/src/"]);
  });

  it("drops clashes whose lanes aren't in the room any more", () => {
    const state: RoomState = {
      lanes: [lane("A", "a")],
      changeSets: [],
      claims: [],
      clashes: [
        {
          id: "c1",
          rule: "R1",
          severity: "warn",
          confidence: 1,
          lanes: ["A", "Z"],
          symbols: [],
          files: [],
          summary: "",
          detail: "",
          suggestion: "",
          firstSeenAt: t,
          lastSeenAt: t,
          state: "open",
        },
      ],
    };
    expect(layoutLaneMap(state).connectors).toEqual([]);
  });
});

describe("layoutDag", () => {
  it("layers nodes by longest path and keeps the plan order within a layer", () => {
    const d = layoutDag(
      ["a", "b", "c", "d"],
      [
        { before: "a", after: "c" },
        { before: "c", after: "d" },
        { before: "b", after: "d" },
      ],
    );
    expect(d.layers).toEqual([["a", "b"], ["c"], ["d"]]);
  });
  it("survives cycles by ignoring back edges", () => {
    const d = layoutDag(
      ["a", "b"],
      [
        { before: "a", after: "b" },
        { before: "b", after: "a" },
      ],
    );
    expect(d.layers.flat().sort()).toEqual(["a", "b"]);
  });
});

describe("stackDays", () => {
  it("fills every day in the window with per-severity counts", () => {
    const days = stackDays(
      [
        { day: "2026-11-24", severity: "high", count: 2 },
        { day: "2026-11-24", severity: "warn", count: 1 },
      ],
      3,
      "2026-11-25",
    );
    expect(days).toEqual([
      { day: "2026-11-23", high: 0, warn: 0, info: 0, total: 0 },
      { day: "2026-11-24", high: 2, warn: 1, info: 0, total: 3 },
      { day: "2026-11-25", high: 0, warn: 0, info: 0, total: 0 },
    ]);
  });
});

describe("useResource's input comparison", () => {
  it("keeps data on screen only for a reload of the same inputs", () => {
    expect(sameDeps(null, ["acme"])).toBe(false); // nothing loaded yet
    expect(sameDeps(["acme"], ["acme"])).toBe(true); // a reload
    expect(sameDeps(["acme"], ["beta"])).toBe(false); // another org on the same page
    expect(sameDeps(["acme", "r1"], ["acme"])).toBe(false);
    const org = { slug: "acme" };
    expect(sameDeps([org], [org])).toBe(true);
    expect(sameDeps([org], [{ slug: "acme" }])).toBe(false);
  });
});
