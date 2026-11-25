import { describe, expect, it } from "vitest";
import {
  ClaimSchema,
  ClashSchema,
  ConfigSchema,
  DecisionSchema,
  defaultConfig,
  LaneChangeSetSchema,
  LaneSchema,
  MergePlanSchema,
  parseDuration,
  RULE_IDS,
  SymbolDefSchema,
} from "../src/index.js";

const now = "2026-01-01T00:00:00.000Z";

describe("Lane", () => {
  it("accepts a full lane", () => {
    const lane = LaneSchema.parse({
      id: "0123456789abcdef",
      repoId: "r",
      worktreePath: "/wt/a",
      laneLabel: "moscow",
      branch: "feat/a",
      baseRef: "origin/main",
      baseCommit: "abc",
      headCommit: null,
      machineId: "m1",
      owner: { githubLogin: "octo" },
      agents: [
        { sessionId: "s1", kind: "claude-code", laneId: "0123456789abcdef", startedAt: now, lastSeenAt: now },
      ],
      lastActivityAt: now,
      status: "active",
    });
    expect(lane.agents[0]?.kind).toBe("claude-code");
  });
  it("rejects unknown agent kinds and statuses", () => {
    expect(() =>
      LaneSchema.parse({
        id: "x",
        repoId: "r",
        worktreePath: "/",
        laneLabel: "l",
        branch: null,
        baseRef: "main",
        baseCommit: "a",
        headCommit: null,
        machineId: "m",
        owner: {},
        agents: [],
        lastActivityAt: now,
        status: "sleeping",
      }),
    ).toThrow();
  });
});

describe("SymbolDef", () => {
  it("requires hashes and a range", () => {
    const def = SymbolDefSchema.parse({
      id: "ts:src/a.ts#f",
      kind: "function",
      name: "f",
      qualifiedName: "f",
      file: "src/a.ts",
      range: { startLine: 1, endLine: 3 },
      exported: true,
      signatureHash: "0123456789abcdef",
      bodyHash: "fedcba9876543210",
    });
    expect(def.signatureText).toBeUndefined();
    expect(() => SymbolDefSchema.parse({ ...def, range: { startLine: 5, endLine: 2 } })).toThrow();
  });
});

describe("LaneChangeSet", () => {
  it("round-trips a change set with special changes", () => {
    const cs = LaneChangeSetSchema.parse({
      laneId: "l1",
      baseCommit: "abc",
      computedAt: now,
      files: [
        { path: "src/a.ts", status: "M", hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 3 }] },
      ],
      symbolChanges: [
        {
          laneId: "l1",
          symbolId: "ts:src/a.ts#f",
          kind: "function",
          changeType: "signature_changed",
          exported: true,
          before: { signatureHash: "a", bodyHash: "b" },
          after: { signatureHash: "c", bodyHash: "b" },
        },
      ],
      referencesAdded: [
        { laneId: "l1", fromSymbolId: null, file: "src/b.ts", line: 10, targetName: "f", confidence: 0.8 },
      ],
      special: [{ kind: "migration", file: "db/migrations/0042_x.sql", changeType: "added", key: "0042" }],
    });
    expect(cs.special[0]?.kind).toBe("migration");
  });
  it("rejects confidence outside 0..1", () => {
    expect(() =>
      LaneChangeSetSchema.parse({
        laneId: "l1",
        baseCommit: "abc",
        computedAt: now,
        files: [],
        symbolChanges: [],
        referencesAdded: [
          { laneId: "l1", fromSymbolId: null, file: "x", line: 1, targetName: "f", confidence: 1.5 },
        ],
        special: [],
      }),
    ).toThrow();
  });
});

describe("Claim, Clash, MergePlan, Decision", () => {
  it("parse valid values", () => {
    ClaimSchema.parse({
      id: "c1",
      laneId: "l1",
      target: { type: "path", glob: "src/auth/**" },
      intent: "refactor auth",
      mode: "exclusive",
      createdAt: now,
      expiresAt: now,
    });
    const clash = ClashSchema.parse({
      id: "0123456789abcdef",
      rule: "R2",
      severity: "high",
      confidence: 0.95,
      lanes: ["l1", "l2"],
      symbols: ["ts:src/auth.ts#login"],
      files: ["src/auth.ts"],
      summary: "s",
      detail: "d",
      suggestion: "g",
      firstSeenAt: now,
      lastSeenAt: now,
      state: "open",
    });
    expect(RULE_IDS).toContain(clash.rule);
    MergePlanSchema.parse({
      order: ["l1", "l2"],
      edges: [{ before: "l1", after: "l2", reason: "r" }],
      cycles: [],
      notes: [],
    });
    expect(DecisionSchema.parse({ kind: "allow" }).kind).toBe("allow");
    expect(DecisionSchema.parse({ kind: "deny", clashes: [clash], reason: "x" }).kind).toBe("deny");
  });
  it("rejects a clash with the same lane twice", () => {
    expect(() =>
      ClashSchema.parse({
        id: "x",
        rule: "R1",
        severity: "warn",
        confidence: 0.9,
        lanes: ["l1", "l1"],
        symbols: [],
        files: [],
        summary: "",
        detail: "",
        suggestion: "",
        firstSeenAt: now,
        lastSeenAt: now,
        state: "open",
      }),
    ).toThrow();
  });
});

describe("Config", () => {
  it("fills defaults", () => {
    const cfg = ConfigSchema.parse({});
    expect(cfg).toEqual(defaultConfig());
    expect(cfg.mode).toBe("warn");
    expect(cfg.rules.R1?.enabled).toBe(true);
    expect(cfg.claims.defaultTtl).toBe("30m");
    expect(cfg.ci.maxPairs).toBe(6);
  });
  it("accepts the documented example", () => {
    const cfg = ConfigSchema.parse({
      base: "origin/main",
      mode: "block",
      languages: ["ts", "py"],
      ignore: ["**/*.generated.ts", "docs/**"],
      rules: { R1: { enabled: true }, R8: { enabled: true, severity: "warn" } },
      claims: { defaultTtl: "45m" },
      ci: { testCommand: "pnpm test", buildCommand: "pnpm build", maxPairs: 6 },
      sync: { enabled: false, hashedSymbols: false },
    });
    expect(cfg.rules.R8?.severity).toBe("warn");
    expect(cfg.languages).toEqual(["ts", "py"]);
  });
  it("rejects unknown keys and bad rule ids", () => {
    expect(() => ConfigSchema.parse({ mode: "yolo" })).toThrow();
    expect(() => ConfigSchema.parse({ rules: { R99: { enabled: true } } })).toThrow();
    expect(() => ConfigSchema.parse({ nope: 1 })).toThrow();
  });
});

describe("parseDuration", () => {
  it("parses s/m/h/d suffixes to milliseconds", () => {
    expect(parseDuration("30m")).toBe(30 * 60_000);
    expect(parseDuration("2h")).toBe(2 * 3_600_000);
    expect(parseDuration("45s")).toBe(45_000);
    expect(parseDuration("1d")).toBe(86_400_000);
  });
  it("rejects garbage", () => {
    expect(() => parseDuration("soon")).toThrow();
    expect(() => parseDuration("-5m")).toThrow();
  });
});
