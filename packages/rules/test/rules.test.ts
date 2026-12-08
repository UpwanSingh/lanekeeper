import type {
  Claim,
  Clash,
  LaneChangeSet,
  ReferenceAdded,
  SpecialChange,
  SymbolChange,
} from "@lanekeeper/protocol";
import { DEFAULT_CONFIG } from "@lanekeeper/protocol";
import { describe, expect, it } from "vitest";
import {
  callersStillFit,
  combinedFailureClash,
  type DetectOptions,
  detectClashes,
  globToRegExp,
  matchesGlob,
  normalizeRoutePath,
  pairKey,
  rulesConfigFrom,
} from "../src/index.ts";

const NOW = "2026-11-25T12:00:00.000Z";
const BASE = "b".repeat(40);
const LOGIN = "ts:src/auth.ts#login";

function cs(laneId: string, parts: Partial<LaneChangeSet> = {}): LaneChangeSet {
  return {
    laneId,
    baseCommit: BASE,
    computedAt: NOW,
    files: [],
    symbolChanges: [],
    referencesAdded: [],
    special: [],
    ...parts,
  };
}

function change(
  laneId: string,
  symbolId: string,
  changeType: SymbolChange["changeType"],
  extra: Partial<SymbolChange> = {},
): SymbolChange {
  return {
    laneId,
    symbolId,
    kind: "function",
    changeType,
    exported: true,
    before: { signatureHash: "s0", bodyHash: "b0" },
    after: { signatureHash: changeType === "signature_changed" ? "s1" : "s0", bodyHash: "b1" },
    ...extra,
  };
}

function ref(
  laneId: string,
  resolved: string | undefined,
  extra: Partial<ReferenceAdded> = {},
): ReferenceAdded {
  return {
    laneId,
    fromSymbolId: "ts:src/app.ts#main",
    file: "src/app.ts",
    line: 12,
    targetName: "login",
    ...(resolved ? { resolved } : {}),
    confidence: 0.95,
    ...extra,
  };
}

const cfg = rulesConfigFrom(DEFAULT_CONFIG);
const opts: DetectOptions = {
  now: NOW,
  lanes: [
    { id: "A", label: "moscow" },
    { id: "B", label: "berlin" },
    { id: "C", label: "lima" },
  ],
};

function detect(sets: LaneChangeSet[], claims: Claim[] = [], o: Partial<DetectOptions> = {}, config = cfg) {
  return detectClashes(sets, claims, config, { ...opts, ...o });
}

function only(clashes: Clash[], rule: string): Clash {
  const matching = clashes.filter((c) => c.rule === rule);
  expect(matching).toHaveLength(1);
  return matching[0]!;
}

describe("R1 SAME_SYMBOL", () => {
  it("warns when both lanes change the body of the same symbol", () => {
    const c = only(
      detect([
        cs("A", { symbolChanges: [change("A", LOGIN, "body_changed")] }),
        cs("B", {
          symbolChanges: [
            change("B", LOGIN, "body_changed", { after: { signatureHash: "s0", bodyHash: "b2" } }),
          ],
        }),
      ]),
      "R1",
    );
    expect(c).toMatchObject({
      severity: "warn",
      confidence: 0.9,
      symbols: [LOGIN],
      files: ["src/auth.ts"],
      state: "open",
    });
    expect(c.summary).toContain("login");
    expect(c.suggestion).toMatch(/moscow|berlin/);
  });

  it("is high when both lanes change the signature differently", () => {
    const a = change("A", LOGIN, "signature_changed");
    const b = change("B", LOGIN, "signature_changed", { after: { signatureHash: "s2", bodyHash: "b2" } });
    expect(
      only(detect([cs("A", { symbolChanges: [a] }), cs("B", { symbolChanges: [b] })]), "R1").severity,
    ).toBe("high");
  });

  it("stays warn when only one side changes the signature", () => {
    const a = change("A", LOGIN, "signature_changed");
    const b = change("B", LOGIN, "body_changed", { after: { signatureHash: "s0", bodyHash: "b9" } });
    expect(
      only(detect([cs("A", { symbolChanges: [a] }), cs("B", { symbolChanges: [b] })]), "R1").severity,
    ).toBe("warn");
  });

  it("ignores identical changes in both lanes", () => {
    const same = { after: { signatureHash: "s1", bodyHash: "b1" } };
    const clashes = detect([
      cs("A", { symbolChanges: [change("A", LOGIN, "signature_changed", same)] }),
      cs("B", { symbolChanges: [change("B", LOGIN, "signature_changed", same)] }),
    ]);
    expect(clashes.filter((c) => c.rule === "R1")).toEqual([]);
  });

  it("ignores different symbols and additions", () => {
    const clashes = detect([
      cs("A", { symbolChanges: [change("A", LOGIN, "body_changed")] }),
      cs("B", {
        symbolChanges: [change("B", "ts:src/auth.ts#logout", "body_changed"), change("B", LOGIN, "added")],
      }),
    ]);
    expect(clashes).toEqual([]);
  });
});

describe("R2 SIGNATURE_BREAK", () => {
  const sig = change("A", LOGIN, "signature_changed", {
    signatureText: "function login(user: User, opts: Opts): void",
    arityBefore: { min: 1, max: 1 },
    arityAfter: { min: 2, max: 2 },
  });

  it("is high when another lane adds a call to the changed symbol", () => {
    const c = only(
      detect([
        cs("A", { symbolChanges: [sig] }),
        cs("B", { referencesAdded: [ref("B", LOGIN, { argCount: 1 })] }),
      ]),
      "R2",
    );
    expect(c).toMatchObject({ severity: "high", confidence: 0.95, lanes: ["A", "B"], symbols: [LOGIN] });
    expect(c.summary).toContain("login");
    expect(c.detail).toContain("function login(user: User, opts: Opts): void");
    expect(c.suggestion).toContain("src/app.ts:12");
    expect(c.locations).toEqual([
      { laneId: "A", file: "src/auth.ts" },
      { laneId: "B", file: "src/app.ts", line: 12 },
    ]);
  });

  it("is high when arity is unknown", () => {
    const plain = change("A", LOGIN, "signature_changed");
    const c = only(
      detect([cs("A", { symbolChanges: [plain] }), cs("B", { referencesAdded: [ref("B", LOGIN)] })]),
      "R2",
    );
    expect(c.severity).toBe("high");
  });

  it("downgrades to warn when the new call still fits the new arity", () => {
    const optional = change("A", LOGIN, "signature_changed", {
      arityBefore: { min: 1, max: 1 },
      arityAfter: { min: 1, max: 2 },
    });
    const c = only(
      detect([
        cs("A", { symbolChanges: [optional] }),
        cs("B", { referencesAdded: [ref("B", LOGIN, { argCount: 1 })] }),
      ]),
      "R2",
    );
    expect(c).toMatchObject({ severity: "warn", confidence: 0.6 });
    expect(c.summary).toMatch(/may still/);
  });

  it("treats a variadic new signature as fitting any argument count above its minimum", () => {
    const variadic = change("A", LOGIN, "signature_changed", {
      arityBefore: { min: 1, max: 1 },
      arityAfter: { min: 1, max: null },
    });
    const c = only(
      detect([
        cs("A", { symbolChanges: [variadic] }),
        cs("B", { referencesAdded: [ref("B", LOGIN, { argCount: 3 })] }),
      ]),
      "R2",
    );
    expect(c.severity).toBe("warn");
  });

  describe("Python required parameters", () => {
    const PY = "py:auth.py#login";
    const severity = (after: SymbolChange["arityAfter"], call: Partial<ReferenceAdded>) =>
      only(
        detect([
          cs("A", {
            symbolChanges: [
              change("A", PY, "signature_changed", {
                arityBefore: { min: 1, max: 2, keywords: ["user", "remember"], requiredPositional: ["user"] },
                arityAfter: after,
              }),
            ],
          }),
          cs("B", { referencesAdded: [ref("B", PY, { argCount: 2, ...call })] }),
        ]),
        "R2",
      ).severity;
    const gainsCode = {
      min: 2,
      max: 3,
      keywords: ["user", "code", "remember"],
      requiredPositional: ["user", "code"],
    };

    it("is high when a call fills a new required parameter by neither position nor name", () => {
      // login("sam", remember=True): two arguments fit 2–3, but `code` is left unfilled.
      expect(severity(gainsCode, { keywords: ["remember"] })).toBe("high");
      // Naming it fills it, and two positional arguments fill it by position.
      expect(severity(gainsCode, { keywords: ["code"] })).toBe("warn");
      expect(severity(gainsCode, {})).toBe("warn");
    });

    it("can't fill a positional-only parameter by name", () => {
      const positionalOnly = { ...gainsCode, keywords: ["remember"], requiredPositional: ["", ""] };
      expect(severity(positionalOnly, { keywords: ["remember"] })).toBe("high");
    });

    it("is high when a required keyword-only parameter isn't passed", () => {
      const otp = { min: 2, max: 3, keywords: ["user", "remember", "otp"], requiredKeywords: ["otp"] };
      expect(severity(otp, { keywords: ["remember"] })).toBe("high");
      expect(severity(otp, { keywords: ["otp"] })).toBe("warn");
    });
  });

  it("matches an unresolved reference by unique name at confidence 0.8", () => {
    const c = only(
      detect([
        cs("A", { symbolChanges: [sig] }),
        cs("B", { referencesAdded: [ref("B", undefined, { confidence: 0.8 })] }),
      ]),
      "R2",
    );
    expect(c.confidence).toBe(0.8);
  });

  it("ignores ambiguous name matches and other names", () => {
    const clashes = detect([
      cs("A", { symbolChanges: [sig] }),
      cs("B", {
        referencesAdded: [
          ref("B", undefined, { confidence: 0.4 }),
          ref("B", undefined, { targetName: "logout", confidence: 0.9 }),
        ],
      }),
    ]);
    expect(clashes).toEqual([]);
  });

  it("ignores references resolved to a different symbol of the same name", () => {
    const clashes = detect([
      cs("A", { symbolChanges: [sig] }),
      cs("B", { referencesAdded: [ref("B", "ts:src/other.ts#login")] }),
    ]);
    expect(clashes).toEqual([]);
  });

  it("is silent when the calling lane made the same signature change", () => {
    const clashes = detect([
      cs("A", { symbolChanges: [sig] }),
      cs("B", {
        symbolChanges: [change("B", LOGIN, "signature_changed", { after: sig.after })],
        referencesAdded: [ref("B", LOGIN)],
      }),
    ]);
    expect(clashes.filter((c) => c.rule === "R2")).toEqual([]);
  });

  it("does not compare a lane with itself", () => {
    expect(detect([cs("A", { symbolChanges: [sig], referencesAdded: [ref("A", LOGIN)] })])).toEqual([]);
  });

  it("caps Tier-2 languages at warn", () => {
    const go = "go:auth/auth.go#Login";
    const c = only(
      detect([
        cs("A", { symbolChanges: [change("A", go, "signature_changed")] }),
        cs("B", { referencesAdded: [ref("B", go, { targetName: "Login" })] }),
      ]),
      "R2",
    );
    expect(c.severity).toBe("warn");
  });

  it("reports one clash per pair and symbol even with several calls", () => {
    const clashes = detect([
      cs("A", { symbolChanges: [sig] }),
      cs("B", {
        referencesAdded: [ref("B", LOGIN, { line: 3 }), ref("B", LOGIN, { line: 9, file: "src/x.ts" })],
      }),
    ]);
    const c = only(clashes, "R2");
    expect(c.files).toEqual(["src/auth.ts", "src/app.ts", "src/x.ts"]);
  });
});

describe("R3 REMOVED_DEPENDENCY", () => {
  it("is high when another lane uses a removed symbol", () => {
    const c = only(
      detect([
        cs("A", { symbolChanges: [change("A", LOGIN, "removed", { after: undefined })] }),
        cs("B", { referencesAdded: [ref("B", LOGIN)] }),
      ]),
      "R3",
    );
    expect(c).toMatchObject({ severity: "high", confidence: 0.95 });
    expect(c.summary).toMatch(/removed/);
  });

  it("names the new symbol for renames", () => {
    const renamed = change("A", LOGIN, "renamed", { renamedTo: "ts:src/auth.ts#signIn" });
    const c = only(
      detect([
        cs("A", { symbolChanges: [renamed] }),
        cs("B", { referencesAdded: [ref("B", LOGIN, { confidence: 0.85 })] }),
      ]),
      "R3",
    );
    expect(c.suggestion).toContain("signIn");
    expect(c.confidence).toBe(0.85);
  });

  it("covers moves to another file", () => {
    const moved = change("A", LOGIN, "moved", { renamedTo: "ts:src/session.ts#login" });
    const c = only(
      detect([cs("A", { symbolChanges: [moved] }), cs("B", { referencesAdded: [ref("B", LOGIN)] })]),
      "R3",
    );
    expect(c.suggestion).toContain("src/session.ts");
  });

  it("is silent when nobody uses the symbol", () => {
    expect(detect([cs("A", { symbolChanges: [change("A", LOGIN, "removed")] }), cs("B")])).toEqual([]);
  });
});

describe("R4 TEXT_OVERLAP", () => {
  const file = (hunks: [number, number][]) => ({
    path: "src/auth.ts",
    status: "M" as const,
    hunks: hunks.map(([oldStart, oldLines]) => ({
      oldStart,
      oldLines,
      newStart: oldStart,
      newLines: oldLines,
    })),
  });

  it("warns on overlapping hunks against the same base", () => {
    const c = only(
      detect([cs("A", { files: [file([[10, 5]])] }), cs("B", { files: [file([[12, 1]])] })]),
      "R4",
    );
    expect(c).toMatchObject({ severity: "warn", confidence: 0.7, files: ["src/auth.ts"] });
  });

  it("stays quiet when both lanes end with the same file (identical edits merge cleanly)", () => {
    const same = (laneId: string, contentHash: string) =>
      cs(laneId, { files: [{ ...file([[10, 5]]), contentHash }] });
    expect(detect([same("A", "c1"), same("B", "c1")])).toEqual([]);
    expect(only(detect([same("A", "c1"), same("B", "c2")]), "R4").severity).toBe("warn");
    // Two lanes adding the same new file with the same content: nothing to merge either.
    const added = (laneId: string, contentHash?: string) =>
      cs(laneId, {
        files: [{ path: "src/new.ts", status: "A", hunks: [], ...(contentHash ? { contentHash } : {}) }],
      });
    expect(detect([added("A", "c9"), added("B", "c9")])).toEqual([]);
    expect(detect([added("A"), added("B")])).toHaveLength(1);
  });

  it("treats adjacent hunks as overlapping, like git does", () => {
    expect(
      detect([cs("A", { files: [file([[10, 2]])] }), cs("B", { files: [file([[12, 1]])] })]),
    ).toHaveLength(1);
    expect(
      detect([cs("A", { files: [file([[10, 0]])] }), cs("B", { files: [file([[10, 0]])] })]),
    ).toHaveLength(1);
  });

  it("ignores separate regions and different bases", () => {
    expect(detect([cs("A", { files: [file([[10, 2]])] }), cs("B", { files: [file([[40, 3]])] })])).toEqual(
      [],
    );
    expect(
      detect([
        cs("A", { files: [file([[10, 2]])] }),
        cs("B", { baseCommit: "c".repeat(40), files: [file([[10, 2]])] }),
      ]),
    ).toEqual([]);
  });

  it("uses merge-tree results as the authority when available", () => {
    const conflicted = new Map([[pairKey("A", "B"), ["src/auth.ts"]]]);
    const clean = new Map([[pairKey("A", "B"), []]]);
    const c = only(
      detect([cs("A", { files: [file([[10, 5]])] }), cs("B", { files: [file([[12, 1]])] })], [], {
        mergeConflicts: conflicted,
      }),
      "R4",
    );
    expect(c).toMatchObject({ severity: "high", confidence: 1 });
    expect(
      detect([cs("A", { files: [file([[10, 5]])] }), cs("B", { files: [file([[12, 1]])] })], [], {
        mergeConflicts: clean,
      }),
    ).toEqual([]);
    // merge-tree also catches conflicts the line pre-check can't see (different bases)
    const other = detect(
      [
        cs("A", { files: [file([[1, 1]])] }),
        cs("B", { baseCommit: "c".repeat(40), files: [file([[90, 1]])] }),
      ],
      [],
      { mergeConflicts: conflicted },
    );
    expect(only(other, "R4").severity).toBe("high");
  });
});

describe("R5 CLAIM_CONFLICT", () => {
  const claim = (extra: Partial<Claim> = {}): Claim => ({
    id: "c1",
    laneId: "A",
    target: { type: "path", glob: "src/auth/**" },
    intent: "refactor auth to sessions",
    mode: "soft",
    createdAt: "2026-11-25T11:50:00.000Z",
    expiresAt: "2026-11-25T12:20:00.000Z",
    ...extra,
  });
  const edit = cs("B", { files: [{ path: "src/auth/session.ts", status: "M", hunks: [] }] });

  it("warns on soft claims and is high on exclusive claims", () => {
    const soft = only(detect([cs("A"), edit], [claim()]), "R5");
    expect(soft).toMatchObject({ severity: "warn", confidence: 1, lanes: ["A", "B"] });
    expect(soft.summary).toContain("refactor auth to sessions");
    expect(only(detect([cs("A"), edit], [claim({ mode: "exclusive" })]), "R5").severity).toBe("high");
  });

  it("matches symbol claims against symbol changes", () => {
    const c = detect(
      [cs("A"), cs("B", { symbolChanges: [change("B", LOGIN, "body_changed")] })],
      [claim({ target: { type: "symbol", symbolId: LOGIN } })],
    );
    expect(only(c, "R5").symbols).toEqual([LOGIN]);
  });

  it("ignores expired claims, own claims, and unrelated paths", () => {
    expect(detect([cs("A"), edit], [claim({ expiresAt: "2026-11-25T11:59:00.000Z" })])).toEqual([]);
    expect(detect([cs("A", { files: edit.files })], [claim()])).toEqual([]);
    expect(
      detect([cs("A"), cs("B", { files: [{ path: "src/api.ts", status: "M", hunks: [] }] })], [claim()]),
    ).toEqual([]);
  });

  it("applies claims from lanes without a change set", () => {
    expect(only(detect([edit], [claim({ laneId: "C" })]), "R5").lanes).toEqual(["C", "B"]);
  });
});

describe("R6 TYPE_SHAPE_CHANGE", () => {
  const iface = "ts:src/types.ts#Session";
  it("warns when a lane changes a type another lane starts using", () => {
    const c = only(
      detect([
        cs("A", { symbolChanges: [change("A", iface, "signature_changed", { kind: "interface" })] }),
        cs("B", { referencesAdded: [ref("B", iface, { targetName: "Session" })] }),
      ]),
      "R6",
    );
    expect(c).toMatchObject({ severity: "warn", confidence: 0.8 });
  });

  it("stays quiet when the shape change only adds members (additive), and warns again when it isn't", () => {
    const use = cs("B", { referencesAdded: [ref("B", iface, { targetName: "Session" })] });
    const additive = change("A", iface, "signature_changed", { kind: "interface", additive: true });
    expect(detect([cs("A", { symbolChanges: [additive] }), use])).toEqual([]);
    const breaking = change("A", iface, "signature_changed", { kind: "interface", additive: false });
    expect(only(detect([cs("A", { symbolChanges: [breaking] }), use]), "R6").severity).toBe("warn");
  });

  it("ignores body-only changes to types", () => {
    expect(
      detect([
        cs("A", { symbolChanges: [change("A", iface, "body_changed", { kind: "class" })] }),
        cs("B", { referencesAdded: [ref("B", iface, { targetName: "Session" })] }),
      ]),
    ).toEqual([]);
  });
});

describe("R7 MIGRATION_COLLISION", () => {
  const mig = (
    file: string,
    seq: string,
    tables: string[] = [],
    seqType: "number" | "timestamp" = "number",
  ): SpecialChange => ({ kind: "migration", file, seq, seqType, tables });

  it("is high when both lanes add the same sequence in one directory", () => {
    const c = only(
      detect([
        cs("A", { special: [mig("db/migrations/0042_add_users.sql", "0042")] }),
        cs("B", { special: [mig("db/migrations/0042_add_orders.sql", "0042")] }),
      ]),
      "R7",
    );
    expect(c).toMatchObject({ severity: "high", confidence: 0.95 });
    expect(c.summary).toContain("0042");
  });

  it("ignores the same number in different directories and different numbers", () => {
    expect(
      detect([
        cs("A", { special: [mig("a/migrations/0042_x.sql", "0042")] }),
        cs("B", { special: [mig("b/migrations/0042_y.sql", "0042")] }),
      ]),
    ).toEqual([]);
    expect(
      detect([
        cs("A", { special: [mig("db/migrations/0042_x.sql", "0042")] }),
        cs("B", { special: [mig("db/migrations/0043_y.sql", "0043")] }),
      ]),
    ).toEqual([]);
  });

  it("warns when timestamped migrations in both lanes touch the same table", () => {
    const a = mig("db/migrate/20261125090000_add_email.rb", "20261125090000", ["users"], "timestamp");
    const b = mig("db/migrate/20261125100000_add_phone.rb", "20261125100000", ["users"], "timestamp");
    expect(only(detect([cs("A", { special: [a] }), cs("B", { special: [b] })]), "R7")).toMatchObject({
      severity: "warn",
      confidence: 0.7,
    });
    const c = mig("db/migrate/20261125100000_add_sku.rb", "20261125100000", ["products"], "timestamp");
    expect(detect([cs("A", { special: [a] }), cs("B", { special: [c] })])).toEqual([]);
  });
});

describe("R8 DEPENDENCY_DIVERGENCE", () => {
  const dep = (after: string): SpecialChange => ({
    kind: "dependency",
    file: "package.json",
    ecosystem: "npm",
    name: "react",
    before: "18.3.0",
    after,
  });

  it("warns when both lanes move a dependency to different versions", () => {
    const c = only(
      detect([cs("A", { special: [dep("19.0.0")] }), cs("B", { special: [dep("18.3.1")] })]),
      "R8",
    );
    expect(c).toMatchObject({ severity: "warn", confidence: 0.9 });
    expect(c.summary).toContain("19.0.0");
    expect(c.summary).toContain("18.3.1");
  });

  it("ignores the same target version", () => {
    expect(detect([cs("A", { special: [dep("19.0.0")] }), cs("B", { special: [dep("19.0.0")] })])).toEqual(
      [],
    );
  });

  it("warns when both lanes touch the same lockfile", () => {
    const lock: SpecialChange = { kind: "lockfile", file: "pnpm-lock.yaml" };
    expect(only(detect([cs("A", { special: [lock] }), cs("B", { special: [lock] })]), "R8").files).toEqual([
      "pnpm-lock.yaml",
    ]);
  });
});

describe("R9 ROUTE_OR_ENV_COLLISION", () => {
  it("warns when both lanes add the same route, whatever the parameter syntax", () => {
    const c = only(
      detect([
        cs("A", { special: [{ kind: "route", file: "src/a.ts", method: "GET", path: "/users/:id" }] }),
        cs("B", {
          special: [{ kind: "route", file: "app/users.py", method: "GET", path: "/users/{user_id}/" }],
        }),
      ]),
      "R9",
    );
    expect(c).toMatchObject({ severity: "warn", confidence: 0.85 });
    expect(c.summary).toContain("GET /users/:id");
  });

  it("ignores different methods", () => {
    expect(
      detect([
        cs("A", { special: [{ kind: "route", file: "a.ts", method: "GET", path: "/users" }] }),
        cs("B", { special: [{ kind: "route", file: "b.ts", method: "POST", path: "/users" }] }),
      ]),
    ).toEqual([]);
  });

  it("warns on the same env var declared with different values, not the same value or code reads", () => {
    const env = (valueHash?: string): SpecialChange => ({
      kind: "env",
      file: ".env.example",
      name: "API_URL",
      ...(valueHash ? { valueHash } : {}),
    });
    expect(
      only(detect([cs("A", { special: [env("h1")] }), cs("B", { special: [env("h2")] })]), "R9").summary,
    ).toContain("API_URL");
    expect(detect([cs("A", { special: [env("h1")] }), cs("B", { special: [env("h1")] })])).toEqual([]);
    expect(detect([cs("A", { special: [env()] }), cs("B", { special: [env()] })])).toEqual([]);
  });

  it("normalizes route paths", () => {
    expect(normalizeRoutePath("/users/{id}/posts/[slug]/")).toBe("/users/:param/posts/:param");
    expect(normalizeRoutePath("users/<int:id>")).toBe("/users/:param");
    expect(normalizeRoutePath("/")).toBe("/");
  });
});

describe("configuration, thresholds and lane compatibility", () => {
  const pair = () => [
    cs("A", { symbolChanges: [change("A", LOGIN, "body_changed")] }),
    cs("B", {
      symbolChanges: [change("B", LOGIN, "body_changed", { after: { signatureHash: "s0", bodyHash: "b7" } })],
    }),
  ];

  it("disables rules and overrides severity from config", () => {
    const off = rulesConfigFrom({ ...DEFAULT_CONFIG, rules: { R1: { enabled: false } } });
    expect(detect(pair(), [], {}, off)).toEqual([]);
    const high = rulesConfigFrom({ ...DEFAULT_CONFIG, rules: { R1: { enabled: true, severity: "high" } } });
    expect(only(detect(pair(), [], {}, high), "R1").severity).toBe("high");
  });

  it("drops clashes below the report threshold", () => {
    const strict = rulesConfigFrom({ ...DEFAULT_CONFIG, reportThreshold: 0.95 });
    expect(detect(pair(), [], {}, strict)).toEqual([]);
  });

  it("skips lane pairs on different base branches", () => {
    const lanes = [
      { id: "A", label: "moscow", baseRef: "origin/main" },
      { id: "B", label: "berlin", baseRef: "origin/release" },
    ];
    expect(detect(pair(), [], { lanes })).toEqual([]);
  });

  it("falls back to lane ids when labels are unknown", () => {
    const c = only(detect(pair(), [], { lanes: [] }), "R1");
    expect(c.summary).toMatch(/\bA\b|\bB\b/);
  });

  it("produces deterministic, order-independent ids and sorted output", () => {
    const x = detect(pair());
    const y = detect([...pair()].reverse());
    expect(x.map((c) => c.id)).toEqual(y.map((c) => c.id));
  });
});

describe("clash state across recomputations", () => {
  const sets = () => [
    cs("A", { symbolChanges: [change("A", LOGIN, "body_changed")] }),
    cs("B", {
      symbolChanges: [change("B", LOGIN, "body_changed", { after: { signatureHash: "s0", bodyHash: "b7" } })],
    }),
  ];

  it("keeps firstSeenAt and acknowledgements while nothing changes", () => {
    const first = detect(sets(), [], { now: "2026-11-25T10:00:00.000Z" });
    const acked = first.map((c) => ({ ...c, state: "acknowledged" as const }));
    const later = detect(sets(), [], { previous: acked, now: NOW });
    expect(later[0]).toMatchObject({
      firstSeenAt: "2026-11-25T10:00:00.000Z",
      lastSeenAt: NOW,
      state: "acknowledged",
    });
  });

  it("reopens an acknowledged clash when either side changes the symbol again", () => {
    const acked = detect(sets()).map((c) => ({ ...c, state: "acknowledged" as const }));
    const changed = sets();
    changed[1]!.symbolChanges[0]!.after = { signatureHash: "s0", bodyHash: "b8" };
    expect(detect(changed, [], { previous: acked })[0]!.state).toBe("open");
  });

  it("keeps suppressed clashes suppressed", () => {
    const suppressed = detect(sets()).map((c) => ({ ...c, state: "suppressed" as const }));
    const changed = sets();
    changed[1]!.symbolChanges[0]!.after = { signatureHash: "s0", bodyHash: "b8" };
    expect(detect(changed, [], { previous: suppressed })[0]!.state).toBe("suppressed");
  });
});

describe("globs", () => {
  it("supports **, *, ?, braces and escapes regex characters", () => {
    expect(matchesGlob("src/auth/a/b.ts", "src/auth/**")).toBe(true);
    expect(matchesGlob("src/auth.ts", "src/auth/**")).toBe(false);
    expect(matchesGlob("src/a.ts", "src/*.ts")).toBe(true);
    expect(matchesGlob("src/x/a.ts", "src/*.ts")).toBe(false);
    expect(matchesGlob("a/b/c.generated.ts", "**/*.generated.ts")).toBe(true);
    expect(matchesGlob("c.generated.ts", "**/*.generated.ts")).toBe(true);
    expect(matchesGlob("db/migrations/1.sql", "db/{migrations,seeds}/*.sql")).toBe(true);
    expect(matchesGlob("db/x/1.sql", "db/{migrations,seeds}/*.sql")).toBe(false);
    expect(matchesGlob("a1.ts", "a?.ts")).toBe(true);
    expect(matchesGlob("a+b(1).ts", "a+b(1).ts")).toBe(true);
    expect(matchesGlob("src/auth", "src/auth/**")).toBe(true);
    expect(globToRegExp("docs/**").test("docs/a/b.md")).toBe(true);
  });
});

describe("R10 COMBINED_FAILURE", () => {
  it("builds a high clash with the first failing test", () => {
    const c = combinedFailureClash({
      a: "12",
      b: "15",
      labelA: "#12",
      labelB: "#15",
      failure: "auth.test.ts > logs in",
      now: NOW,
    });
    expect(c).toMatchObject({ rule: "R10", severity: "high", confidence: 1, lanes: ["12", "15"] });
    expect(c.summary).toContain("#12 + #15 fail together");
    expect(c.summary).toContain("auth.test.ts > logs in");
  });
});

describe("per-pair limits and scope", () => {
  const ADD = "ts:src/auth.ts#add";
  const two = (laneId: string, changeType: SymbolChange["changeType"]) => [
    change(
      laneId,
      LOGIN,
      changeType,
      laneId === "A" ? {} : { after: { signatureHash: "s0", bodyHash: "b2" } },
    ),
    change(laneId, ADD, changeType, laneId === "A" ? {} : { after: { signatureHash: "s0", bodyHash: "b2" } }),
  ];

  it("stops at maxPerPair for API breaks, same-symbol edits and migrations", () => {
    const apis = [
      cs("A", { symbolChanges: two("A", "signature_changed") }),
      cs("B", { referencesAdded: [ref("B", LOGIN), ref("B", ADD, { targetName: "add", line: 13 })] }),
    ];
    expect(detect(apis).filter((c) => c.rule === "R2")).toHaveLength(2);
    expect(detect(apis, [], { maxPerPair: 1 }).filter((c) => c.rule === "R2")).toHaveLength(1);

    const same = [
      cs("A", { symbolChanges: two("A", "body_changed") }),
      cs("B", { symbolChanges: two("B", "body_changed") }),
    ];
    expect(detect(same).filter((c) => c.rule === "R1")).toHaveLength(2);
    expect(detect(same, [], { maxPerPair: 1 }).filter((c) => c.rule === "R1")).toHaveLength(1);

    const mig = (file: string, seq: string): SpecialChange => ({
      kind: "migration",
      file,
      seq,
      seqType: "number",
      tables: [],
    });
    const migrations = [
      cs("A", {
        special: [mig("db/migrations/0042_a.sql", "0042"), mig("db/migrations/0043_a.sql", "0043")],
      }),
      cs("B", {
        special: [mig("db/migrations/0042_b.sql", "0042"), mig("db/migrations/0043_b.sql", "0043")],
      }),
    ];
    expect(detect(migrations).filter((c) => c.rule === "R7")).toHaveLength(2);
    expect(detect(migrations, [], { maxPerPair: 1 }).filter((c) => c.rule === "R7")).toHaveLength(1);
  });

  it("scopes claims to the listed lanes when no claim or claim lane is named", () => {
    const claim: Claim = {
      id: "c1",
      laneId: "A",
      target: { type: "path", glob: "src/**" },
      intent: "refactor",
      mode: "soft",
      createdAt: NOW,
      expiresAt: "2026-11-26T00:00:00.000Z",
    };
    const sets = [cs("A"), cs("B", { files: [{ path: "src/x.ts", status: "M", hunks: [] }] })];
    expect(detect(sets, [claim], { only: { lanes: new Set(["C"]) } })).toEqual([]);
    expect(detect(sets, [claim], { only: { lanes: new Set(["B"]) } }).map((c) => c.rule)).toEqual(["R5"]);
  });

  it("doesn't call a signature fitting when the old one took any keyword and the new one names them", () => {
    expect(
      callersStillFit({
        arityBefore: { min: 1, max: 1, keywords: null },
        arityAfter: { min: 1, max: 2, keywords: ["user", "opts"] },
      }),
    ).toBe(false);
    expect(
      callersStillFit({
        arityBefore: { min: 1, max: 1, keywords: ["user"] },
        arityAfter: { min: 1, max: 2, keywords: ["user", "opts"] },
      }),
    ).toBe(true);
  });
});
