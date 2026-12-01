import type { Clash, LaneChangeSet, ReferenceAdded, SpecialChange, SymbolChange } from "@lanekeeper/protocol";
import { MAX_TRIAGE_REASONS, TriageReportSchema } from "@lanekeeper/protocol";
import { describe, expect, it } from "vitest";
import { type TriageInput, triage } from "../src/triage.ts";

const NOW = "2026-12-01T00:00:00.000Z";
const BASE = "b".repeat(40);
const LOGIN = "ts:src/auth.ts#login";

const file = (path: string, status: "A" | "M" | "D" | "R" = "M") => ({
  path,
  status,
  hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 }],
});
const change = (
  symbolId: string,
  changeType: SymbolChange["changeType"],
  extra: Partial<SymbolChange> = {},
) => ({ laneId: "A", symbolId, kind: "function", changeType, exported: true, ...extra }) as SymbolChange;
const ref = (laneId: string, file: string, line: number, resolved = LOGIN): ReferenceAdded => ({
  laneId,
  fromSymbolId: null,
  file,
  line,
  targetName: "login",
  resolved,
  confidence: 0.9,
});
const lane = (laneId: string, parts: Partial<LaneChangeSet> = {}): LaneChangeSet => ({
  laneId,
  baseCommit: BASE,
  computedAt: NOW,
  files: [],
  symbolChanges: [],
  referencesAdded: [],
  special: [],
  ...parts,
});
const clash = (severity: "high" | "warn"): Clash => ({
  id: `c-${severity}`,
  rule: severity === "high" ? "R2" : "R4",
  severity,
  confidence: 0.9,
  lanes: ["A", "B"],
  symbols: [],
  files: [],
  summary: "",
  detail: "",
  suggestion: "",
  firstSeenAt: NOW,
  lastSeenAt: NOW,
  state: "open",
});
const run = (subject: LaneChangeSet, extra: Partial<TriageInput> = {}) =>
  triage({ subject: { kind: "pr", id: "7" }, lane: subject, others: [], clashes: [], now: NOW, ...extra });

describe("triage tiers", () => {
  it("calls a body-only change to an analyzed file contained", () => {
    const r = run(
      lane("A", { files: [file("src/auth.ts")], symbolChanges: [change(LOGIN, "body_changed")] }),
    );
    expect(r).toMatchObject({ tier: "contained", reasons: [{ code: "no_api_change" }], apiChanges: [] });
  });

  it("needs a human for a breaking change with uses on main in files the change didn't touch", () => {
    const r = run(
      lane("A", { files: [file("src/auth.ts")], symbolChanges: [change(LOGIN, "signature_changed")] }),
      {
        baseUses: () => [{ file: "src/billing.ts", line: 12 }],
      },
    );
    expect(r.tier).toBe("needs_human");
    expect(r.reasons).toContainEqual({ code: "breaking_api_change_with_users_elsewhere", symbolId: LOGIN });
    expect(r.apiChanges[0]).toMatchObject({
      symbolId: LOGIN,
      usersElsewhere: [{ where: "base", file: "src/billing.ts", line: 12 }],
      usersElsewhereTotal: 1,
    });
  });

  it("is coordinated when every use on main is in a file the change also updates", () => {
    const r = run(
      lane("A", {
        // The edit to src/app.ts rewrites line 4, the existing call.
        files: [
          file("src/auth.ts"),
          {
            path: "src/app.ts",
            status: "M",
            hunks: [{ oldStart: 4, oldLines: 1, newStart: 4, newLines: 1 }],
          },
        ],
        symbolChanges: [change(LOGIN, "signature_changed")],
        referencesAdded: [ref("A", "src/app.ts", 4)],
      }),
      { baseUses: () => [{ file: "src/app.ts", line: 4 }] },
    );
    expect(r.tier).toBe("coordinated");
    expect(r.reasons).toContainEqual({ code: "api_change_users_updated", symbolId: LOGIN });
    expect(r.apiChanges[0]).toMatchObject({ usersUpdatedHere: 1, usersElsewhereTotal: 0 });
  });

  it("needs a human when an existing call on main isn't rewritten, even in a file the change edits", () => {
    // The change edits src/app.ts (line 1, an import) but leaves its existing login() call on line 9 alone.
    const r = run(
      lane("A", {
        files: [
          file("src/auth.ts"),
          {
            path: "src/app.ts",
            status: "M",
            hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 }],
          },
        ],
        symbolChanges: [change(LOGIN, "signature_changed")],
      }),
      { baseUses: () => [{ file: "src/app.ts", line: 9 }] },
    );
    expect(r.tier).toBe("needs_human");
    expect(r.apiChanges[0]!.usersElsewhere).toEqual([{ where: "base", file: "src/app.ts", line: 9 }]);
  });

  it("is coordinated when a changed API has no known users", () => {
    const r = run(lane("A", { files: [file("src/auth.ts")], symbolChanges: [change(LOGIN, "removed")] }));
    expect(r).toMatchObject({ tier: "coordinated", reasons: [{ code: "api_change_unused_elsewhere" }] });
  });

  it("needs a human when another open lane starts using the changed API", () => {
    const other = lane("B", {
      files: [file("src/report.ts", "A")],
      referencesAdded: [ref("B", "src/report.ts", 2)],
    });
    const r = run(lane("A", { files: [file("src/auth.ts")], symbolChanges: [change(LOGIN, "renamed")] }), {
      others: [other],
    });
    expect(r.tier).toBe("needs_human");
    expect(r.apiChanges[0]!.usersElsewhere).toEqual([
      { where: "lane", laneId: "B", file: "src/report.ts", line: 2 },
    ]);
  });

  it("doesn't count a signature change every old call still fits (a defaulted param, a renamed positional one)", () => {
    const defaulted = change(LOGIN, "signature_changed", {
      arityBefore: { min: 1, max: 1 },
      arityAfter: { min: 1, max: 2 },
    });
    const uses = { baseUses: () => [{ file: "src/billing.ts", line: 3 }] };
    expect(run(lane("A", { files: [file("src/auth.ts")], symbolChanges: [defaulted] }), uses).tier).toBe(
      "contained",
    );
    // A new required parameter, or a Python keyword that's gone, breaks old calls.
    const required = change(LOGIN, "signature_changed", {
      arityBefore: { min: 1, max: 1 },
      arityAfter: { min: 2, max: 2 },
    });
    expect(run(lane("A", { files: [file("src/auth.ts")], symbolChanges: [required] }), uses).tier).toBe(
      "needs_human",
    );
    const keyword = change("py:app/auth.py#login", "signature_changed", {
      arityBefore: { min: 1, max: 2, keywords: ["user", "remember"] },
      arityAfter: { min: 1, max: 2, keywords: ["user", "keep"] },
    });
    expect(run(lane("A", { files: [file("app/auth.py")], symbolChanges: [keyword] }), uses).tier).toBe(
      "needs_human",
    );
    // Without arity on both sides it can't tell, so it assumes it breaks.
    const unknown = change(LOGIN, "signature_changed");
    expect(run(lane("A", { files: [file("src/auth.ts")], symbolChanges: [unknown] }), uses).tier).toBe(
      "needs_human",
    );
  });

  it("needs a human for any change to an existing migration, not only a new one", () => {
    const isMigration = (f: string) => f.startsWith("alembic/versions/");
    const edit = lane("A", { files: [file("alembic/versions/7e8f_add_index.py")] });
    expect(run(edit, { migration: isMigration })).toMatchObject({
      tier: "needs_human",
      reasons: [{ code: "special_change_migration", detail: "alembic/versions/7e8f_add_index.py" }],
    });
  });

  it("doesn't count additive shape changes, private symbols or additions as API changes", () => {
    const r = run(
      lane("A", {
        files: [file("src/auth.ts")],
        symbolChanges: [
          change("ts:src/auth.ts#Options", "signature_changed", { kind: "interface", additive: true }),
          change("ts:src/auth.ts#helper", "signature_changed", { exported: false }),
          change("ts:src/auth.ts#fresh", "added"),
        ],
      }),
      { baseUses: () => [{ file: "src/elsewhere.ts", line: 1 }] },
    );
    expect(r).toMatchObject({ tier: "contained", apiChanges: [] });
  });

  it("weighs special changes: migrations need a human, dependencies are coordinated", () => {
    const migration: SpecialChange = {
      kind: "migration",
      file: "db/0002_users.sql",
      seq: "0002",
      seqType: "number",
      tables: ["users"],
    };
    const dep: SpecialChange = {
      kind: "dependency",
      file: "package.json",
      ecosystem: "npm",
      name: "zod",
      before: "4.0.0",
      after: "4.1.0",
    };
    expect(run(lane("A", { files: [file("db/0002_users.sql", "A")], special: [migration] })).tier).toBe(
      "needs_human",
    );
    const d = run(lane("A", { files: [file("package.json")], special: [dep] }));
    expect(d).toMatchObject({ tier: "coordinated", reasons: [{ code: "special_change_dependency" }] });
    expect(d.special).toEqual([dep]);
  });

  it("weighs clashes: a high one needs a human, a warning is coordinated", () => {
    const subject = lane("A", { files: [file("src/a.ts")] });
    expect(run(subject, { clashes: [clash("high")] })).toMatchObject({
      tier: "needs_human",
      clashes: { high: 1, warn: 0 },
    });
    expect(run(subject, { clashes: [clash("warn")] })).toMatchObject({
      tier: "coordinated",
      clashes: { high: 0, warn: 1 },
    });
  });

  it("can't call contained what it couldn't fully analyze (by-name languages, config, deleted assets)", () => {
    expect(run(lane("A", { files: [file("cmd/main.go")] }))).toMatchObject({
      tier: "coordinated",
      reasons: [{ code: "analysis_shallow", detail: "cmd/main.go" }],
    });
    expect(run(lane("A", { files: [file("config/app.yaml")] })).tier).toBe("coordinated");
    expect(run(lane("A", { files: [file("public/logo.png", "D")] })).tier).toBe("coordinated");
    // The caller knows what was skipped (a file too large to parse, say).
    expect(
      run(lane("A", { files: [file("src/huge.ts")] }), { shallow: (f) => f === "src/huge.ts" }).tier,
    ).toBe("coordinated");
    // Prose can't break a build.
    expect(run(lane("A", { files: [file("docs/guide.md"), file("README.md")] })).tier).toBe("contained");
  });

  it("needs a human for paths a policy tags for review", () => {
    const r = run(lane("A", { files: [file("src/payments/charge.ts")] }), { policyTags: ["payments"] });
    expect(r).toMatchObject({ tier: "needs_human", policyTags: ["payments"] });
    expect(r.reasons).toContainEqual({ code: "policy_requires_review", detail: "payments" });
  });
});

describe("triage reports", () => {
  it("always produce a valid, bounded report, the same for the same input", () => {
    const many = lane("A", { files: Array.from({ length: 300 }, (_, i) => file(`cfg/${i}.yaml`)) });
    const r = run(many);
    expect(TriageReportSchema.safeParse(r).success).toBe(true);
    expect(r.reasons.length).toBeLessThanOrEqual(MAX_TRIAGE_REASONS);
    expect(r.reasons.at(-1)).toMatchObject({
      code: "analysis_shallow",
      detail: expect.stringMatching(/more files/),
    });
    expect(run(many)).toEqual(r);
  });

  it("keep the most cautious reasons when trimming to the bound, so the tier can't drop", () => {
    // 150 unused API changes (coordinated) come before the high clash (needs a human) in the reasons.
    const changes = Array.from({ length: 150 }, (_, i) => change(`ts:src/a.ts#f${i}`, "removed"));
    const r = run(lane("A", { files: [file("src/a.ts")], symbolChanges: changes }), {
      clashes: [clash("high")],
    });
    expect(r.reasons.length).toBeLessThanOrEqual(MAX_TRIAGE_REASONS);
    expect(r.tier).toBe("needs_human");
    expect(r.reasons[0]).toMatchObject({ code: "high_clash" });
    expect(TriageReportSchema.safeParse(r).success).toBe(true);
  });

  it("report what the subject is, its base and when", () => {
    const r = run(lane("A", { files: [file("src/a.ts")] }));
    expect(r).toMatchObject({ subject: { kind: "pr", id: "7" }, baseCommit: BASE, computedAt: NOW });
  });
});

describe("triage details", () => {
  const renamed = lane("A", { files: [file("src/auth.ts")], symbolChanges: [change(LOGIN, "renamed")] });

  it("counts an unresolved use only when its name matches with good confidence", () => {
    const unsure = (name: string, confidence: number): ReferenceAdded => {
      const { resolved: _r, ...rest } = ref("B", "src/b.ts", 4);
      return { ...rest, targetName: name, confidence };
    };
    const weak = lane("B", { referencesAdded: [unsure("login", 0.5), unsure("logout", 0.9)] });
    expect(run(renamed, { others: [weak] }).reasons).toEqual([
      { code: "api_change_unused_elsewhere", symbolId: LOGIN },
    ]);
    const sure = lane("B", { referencesAdded: [unsure("login", 0.9)] });
    expect(run(renamed, { others: [sure] }).apiChanges[0]?.usersElsewhereTotal).toBe(1);
  });

  it("treats a renamed file's old path as rewritten too: only uses outside the change's lines stay old", () => {
    const moved = lane("A", {
      files: [
        {
          path: "src/login.ts",
          oldPath: "src/auth.ts",
          status: "R",
          hunks: [{ oldStart: 3, oldLines: 1, newStart: 3, newLines: 1 }],
        },
      ],
      symbolChanges: [change(LOGIN, "renamed")],
    });
    const r = run(moved, {
      baseUses: () => [
        { file: "src/auth.ts", line: 3 },
        { file: "src/auth.ts", line: 9 },
      ],
    });
    expect(r.apiChanges[0]?.usersElsewhere).toEqual([{ where: "base", file: "src/auth.ts", line: 9 }]);
  });

  it("keeps a change to a symbol id it can't parse, with no file", () => {
    const odd = lane("A", {
      files: [file("src/auth.ts")],
      symbolChanges: [change("not-a-symbol-id", "renamed")],
    });
    expect(run(odd).apiChanges[0]).toMatchObject({ symbolId: "not-a-symbol-id", file: "" });
  });

  it("counts several clashes in words", () => {
    const subject = lane("A", { files: [file("src/a.ts")] });
    const two = (severity: "high" | "warn") => [
      clash(severity),
      { ...clash(severity), id: `c2-${severity}` },
    ];
    const r = run(subject, { clashes: [...two("high"), ...two("warn")] });
    expect(r.reasons).toEqual(
      expect.arrayContaining([
        { code: "high_clash", detail: "2 high-severity clashes" },
        { code: "warn_clash", detail: "2 warnings" },
      ]),
    );
  });
});
