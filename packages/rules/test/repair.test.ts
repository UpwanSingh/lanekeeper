import type { Clash, LaneChangeSet, ReferenceAdded, SymbolChange } from "@lanekeeper/protocol";
import { DEFAULT_CONFIG, RepairBriefSchema, repairPrompt } from "@lanekeeper/protocol";
import { describe, expect, it } from "vitest";
import { clashUses, detectClashes, repairBrief, rulesConfigFrom } from "../src/index.ts";

const cfg = rulesConfigFrom(DEFAULT_CONFIG);
const NOW = "2026-12-01T12:00:00.000Z";
const BASE = "c".repeat(40);
const LOGIN = "ts:src/auth.ts#login";

const cs = (laneId: string, parts: Partial<LaneChangeSet> = {}): LaneChangeSet => ({
  laneId,
  baseCommit: BASE,
  computedAt: NOW,
  files: [],
  symbolChanges: [],
  referencesAdded: [],
  special: [],
  ...parts,
});
const change = (
  symbolId: string,
  changeType: SymbolChange["changeType"],
  extra: Partial<SymbolChange> = {},
) =>
  ({
    laneId: "A",
    symbolId,
    kind: "function",
    changeType,
    exported: true,
    before: { signatureHash: "s0", bodyHash: "b0" },
    after: { signatureHash: changeType === "signature_changed" ? "s1" : "s0", bodyHash: "b1" },
    ...extra,
  }) as SymbolChange;
const use = (line: number, extra: Partial<ReferenceAdded> = {}): ReferenceAdded => ({
  laneId: "B",
  fromSymbolId: "ts:src/report.ts#report",
  file: "src/report.ts",
  line,
  targetName: "login",
  resolved: LOGIN,
  confidence: 0.95,
  usage: "call",
  argCount: 1,
  ...extra,
});
const party = (laneId: string) => ({
  kind: "lane" as const,
  id: laneId,
  label: `lane ${laneId.toLowerCase()}`,
});
const opts = { now: NOW, baseCommit: BASE, party };
const clashesOf = (sets: LaneChangeSet[]) => detectClashes(sets, [], cfg, { now: NOW });
const first = (sets: LaneChangeSet[], rule: string): Clash => {
  const c = clashesOf(sets).find((x) => x.rule === rule);
  if (!c) throw new Error(`no ${rule}`);
  return c;
};

const twoArgs = change(LOGIN, "signature_changed", {
  arityBefore: { min: 1, max: 1, keywords: null },
  arityAfter: { min: 2, max: 2, keywords: null },
  signatureText: "export function login(\n  user: string,\n  opts: { remember: boolean },\n): boolean",
});

describe("repair briefs (PLAN-V3 F3)", () => {
  it("briefs the lane that adds the broken calls, with the change it adapts to", () => {
    const sets = [cs("A", { symbolChanges: [twoArgs] }), cs("B", { referencesAdded: [use(4), use(9)] })];
    const clash = first(sets, "R2");
    const brief = repairBrief(clash, sets, opts);
    expect(brief).not.toBeNull();
    expect(RepairBriefSchema.safeParse(brief).success).toBe(true);
    expect(brief).toMatchObject({
      version: 1,
      clashId: clash.id,
      rule: "R2",
      subject: { kind: "lane", id: "B", label: "lane b" },
      cause: { kind: "lane", id: "A", label: "lane a" },
      symbol: { id: LOGIN, kind: "function", change: "signature_changed", arityAfter: { min: 2, max: 2 } },
      uses: [
        { file: "src/report.ts", line: 4, usage: "call", argCount: 1 },
        { file: "src/report.ts", line: 9, usage: "call", argCount: 1 },
      ],
      baseCommit: BASE,
      createdAt: NOW,
    });
    // The signature from the source comes as one line, so it can't break out of the prompt's facts.
    expect(brief?.symbol.signature).toBe(
      "export function login( user: string, opts: { remember: boolean }, ): boolean",
    );
    expect(repairPrompt(brief!)).toContain("src/report.ts:4 (a call with 1 argument; it now takes 2)");
  });

  it("lists only the calls the new signature breaks, and none when they all still fit", () => {
    const sets = [
      cs("A", { symbolChanges: [twoArgs] }),
      cs("B", { referencesAdded: [use(4), use(5, { argCount: 2 })] }),
    ];
    expect(repairBrief(first(sets, "R2"), sets, opts)?.uses.map((u) => u.line)).toEqual([4]);
    const fitting = [
      cs("A", { symbolChanges: [twoArgs] }),
      cs("B", { referencesAdded: [use(5, { argCount: 2 })] }),
    ];
    expect(repairBrief(first(fitting, "R2"), fitting, opts)).toBeNull();
  });

  it("tells a removed or renamed symbol's users where to go, and skips uses already moved to the new name", () => {
    const renamed = change(LOGIN, "renamed", {
      renamedTo: "ts:src/auth.ts#signIn",
      arityAfter: { min: 1, max: 1, keywords: null },
      signatureText: "export function signIn(user: string): boolean",
    });
    const sets = [
      cs("A", { symbolChanges: [renamed] }),
      cs("B", {
        referencesAdded: [use(4), use(6, { resolved: "ts:src/auth.ts#signIn", targetName: "signIn" })],
      }),
    ];
    const brief = repairBrief(first(sets, "R3"), sets, opts);
    expect(brief).toMatchObject({
      rule: "R3",
      symbol: { change: "renamed", renamedTo: "ts:src/auth.ts#signIn" },
      uses: [{ line: 4 }],
    });
    expect(RepairBriefSchema.safeParse(brief).success).toBe(true);
    // A rename has no "new signature" to show: the arity and signature of a changed signature only.
    expect(brief?.symbol).not.toHaveProperty("arityAfter");
    expect(brief?.symbol).not.toHaveProperty("signature");
  });

  it("briefs a shape change (R6) and a constructor change (R2 on a class)", () => {
    const user = "ts:src/types.ts#User";
    const shape = [
      cs("A", { symbolChanges: [change(user, "signature_changed", { kind: "interface" })] }),
      cs("B", {
        referencesAdded: [use(3, { resolved: user, targetName: "User", usage: "type", argCount: undefined })],
      }),
    ];
    expect(repairBrief(first(shape, "R6"), shape, opts)).toMatchObject({
      rule: "R6",
      symbol: { id: user, kind: "interface" },
      uses: [{ line: 3, usage: "type" }],
    });
    const svc = "ts:src/svc.ts#Service";
    const ctor = [
      cs("A", {
        symbolChanges: [
          change(svc, "signature_changed", {
            kind: "class",
            arityBefore: { min: 0, max: 0, keywords: null },
            arityAfter: { min: 1, max: 1, keywords: null },
          }),
        ],
      }),
      cs("B", {
        referencesAdded: [use(7, { resolved: svc, targetName: "Service", usage: "new", argCount: 0 })],
      }),
    ];
    expect(repairBrief(first(ctor, "R2"), ctor, opts)).toMatchObject({
      rule: "R2",
      symbol: { kind: "class" },
      uses: [{ line: 7, usage: "new", argCount: 0 }],
    });
  });

  it("uses the same uses detection does: no weak guesses, and at most fifty", () => {
    const weak = use(8, { resolved: undefined, confidence: 0.5 });
    const many = Array.from({ length: 60 }, (_, i) => use(i + 10));
    const sets = [cs("A", { symbolChanges: [twoArgs] }), cs("B", { referencesAdded: [weak, ...many] })];
    const brief = repairBrief(first(sets, "R2"), sets, opts);
    expect(brief?.uses).toHaveLength(50);
    expect(brief?.uses.some((u) => u.line === 8)).toBe(false);
    // A use silenced in the source (a lanekeeper-ignore comment for this rule) isn't listed either.
    const quiet = [
      cs("A", { symbolChanges: [twoArgs] }),
      cs("B", { referencesAdded: [use(4, { suppressedRules: ["R2"] }), use(5)] }),
    ];
    expect(repairBrief(first(quiet, "R2"), quiet, opts)?.uses.map((u) => u.line)).toEqual([5]); // A use matched only by name, with good confidence, counts as detection counts it.
    const byName = [
      cs("A", { symbolChanges: [twoArgs] }),
      cs("B", { referencesAdded: [use(6, { resolved: undefined, confidence: 0.9 })] }),
    ];
    expect(repairBrief(first(byName, "R2"), byName, opts)?.uses.map((u) => u.line)).toEqual([6]);
  });

  it("drops a use whose path couldn't be shown to an agent, and gives up when none is left", () => {
    const sets = [
      cs("A", { symbolChanges: [twoArgs] }),
      cs("B", { referencesAdded: [use(4, { file: "../outside.ts" }), use(5)] }),
    ];
    expect(repairBrief(first(sets, "R2"), sets, opts)?.uses.map((u) => u.line)).toEqual([5]);
    const only = [
      cs("A", { symbolChanges: [twoArgs] }),
      cs("B", { referencesAdded: [use(4, { file: "/abs.ts" })] }),
    ];
    expect(repairBrief(first(only, "R2"), only, opts)).toBeNull();
  });

  it("has nothing for clashes a repair can't fix, or lanes it wasn't given", () => {
    const sets = [
      cs("A", { symbolChanges: [change(LOGIN, "body_changed")] }),
      cs("B", {
        symbolChanges: [
          change(LOGIN, "body_changed", { laneId: "B", after: { signatureHash: "s0", bodyHash: "b2" } }),
        ],
      }),
    ];
    expect(repairBrief(first(sets, "R1"), sets, opts)).toBeNull();
    const api = [cs("A", { symbolChanges: [twoArgs] }), cs("B", { referencesAdded: [use(4)] })];
    expect(repairBrief(first(api, "R2"), [api[0]!], opts)).toBeNull();
  });

  it("finds no uses for a clash without a symbol, or a symbol the changing lane doesn't change", () => {
    const sets = [cs("A", { symbolChanges: [twoArgs] }), cs("B", { referencesAdded: [use(4)] })];
    const clash = first(sets, "R2");
    expect(clashUses({ ...clash, symbols: [] }, sets)).toBeNull();
    expect(clashUses({ ...clash, symbols: ["ts:src/auth.ts#other"] }, sets)).toBeNull();
    expect(clashUses(clash, sets)?.uses.map((u) => u.line)).toEqual([4]);
  });

  it("counts a function passed as a value as broken unless the new signature takes everything the old one did", () => {
    const value = use(4, { usage: "identifier", argCount: undefined });
    const sets = [cs("A", { symbolChanges: [twoArgs] }), cs("B", { referencesAdded: [value] })];
    expect(repairBrief(first(sets, "R2"), sets, opts)?.uses).toEqual([
      { file: "src/report.ts", line: 4, usage: "identifier" },
    ]);
    const widened = change(LOGIN, "signature_changed", {
      arityBefore: { min: 1, max: 1, keywords: null },
      arityAfter: { min: 1, max: 2, keywords: null },
    });
    const ok = [
      cs("A", { symbolChanges: [widened] }),
      cs("B", { referencesAdded: [value, use(5, { argCount: 3 })] }),
    ];
    expect(repairBrief(first(ok, "R2"), ok, opts)?.uses.map((u) => u.line)).toEqual([5]);
  });

  it("shows what it's given and gives up on anything that wouldn't make a valid brief", () => {
    const bare = use(4, { usage: undefined, argCount: undefined });
    const sets = [
      cs("A", { symbolChanges: [change(LOGIN, "removed")] }),
      cs("B", { referencesAdded: [bare] }),
    ];
    const clash = first(sets, "R3");
    const plain = repairBrief(clash, sets, { ...opts, party: (id) => ({ kind: "pr", id }) });
    expect(plain).toMatchObject({
      subject: { kind: "pr", id: "B" },
      uses: [{ file: "src/report.ts", line: 4 }],
    });
    expect(plain?.subject).not.toHaveProperty("label");
    expect(plain?.uses[0]).not.toHaveProperty("usage");
    // The base branch can't be repaired by an agent, and a brief that fails its own contract isn't handed out.
    expect(
      repairBrief(clash, sets, { ...opts, party: (id) => ({ kind: id === "B" ? "base" : "pr", id }) }),
    ).toBeNull();
    expect(repairBrief(clash, sets, { ...opts, baseCommit: "not-a-commit" })).toBeNull();
  });
});
