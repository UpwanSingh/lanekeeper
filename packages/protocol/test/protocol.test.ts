import { describe, expect, it } from "vitest";
import {
  ClaimSchema,
  ClashSchema,
  canonicalJson,
  clashId,
  DEFAULT_CONFIG,
  hex16,
  LaneChangeSetSchema,
  LanekeeperConfigSchema,
  laneIdFor,
  parseDuration,
  parseSymbolId,
  RULE_NAMES,
  repoIdFromRemote,
  SymbolDefSchema,
  sha256Hex,
  symbolIdOf,
} from "../src/index.ts";

describe("sha256Hex", () => {
  it("matches the NIST test vectors", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    );
  });

  it("hashes multi-byte UTF-8 the same way as WebCrypto would", () => {
    // computed with `printf 'héllo ✓' | shasum -a 256`
    expect(sha256Hex("héllo ✓")).toBe("5657cdef8a85a584e0e961e6f8247cf5d3f8ed21496ed6fdbcfd43a761e94245");
  });

  it("handles inputs that cross the 55/56/64 byte padding boundaries", () => {
    const seen = new Set<string>();
    for (const n of [55, 56, 63, 64, 65, 119, 120, 1000]) {
      const h = sha256Hex("a".repeat(n));
      expect(h).toMatch(/^[0-9a-f]{64}$/);
      seen.add(h);
    }
    expect(seen.size).toBe(8);
    expect(sha256Hex("a".repeat(1000))).toBe(
      "41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3",
    );
  });

  it("hex16 truncates to 16 hex chars", () => {
    expect(hex16("abc")).toBe("ba7816bf8f01cfea");
  });
});

describe("ids", () => {
  it("normalizes equivalent remote URLs to the same repo id", () => {
    const a = repoIdFromRemote("git@github.com:Acme/Web.git");
    const b = repoIdFromRemote("https://github.com/acme/web");
    const c = repoIdFromRemote("ssh://git@github.com/acme/web.git/");
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(repoIdFromRemote("https://github.com/acme/api")).not.toBe(a);
  });

  it("derives a 16-hex lane id from repo, worktree and branch", () => {
    const id = laneIdFor("repo", "/w/moscow", "feat/a");
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(laneIdFor("repo", "/w/moscow", "feat/b")).not.toBe(id);
    expect(laneIdFor("repo", "/w/moscow", null)).not.toBe(id);
  });

  it("formats symbol ids as lang:path#qualifiedName", () => {
    expect(symbolIdOf("ts", "src/auth.ts", "AuthService.login")).toBe("ts:src/auth.ts#AuthService.login");
  });

  it("round-trips symbol ids whose name or path contains #", () => {
    const priv = symbolIdOf("ts", "a.ts", "Foo.#bar");
    expect(parseSymbolId(priv)).toEqual({ lang: "ts", file: "a.ts", qualifiedName: "Foo.#bar" });
    const odd = symbolIdOf("py", "notes/#1 100%.py", "run");
    expect(parseSymbolId(odd)).toEqual({ lang: "py", file: "notes/#1 100%.py", qualifiedName: "run" });
    expect(parseSymbolId("garbage")).toBeNull();
  });

  it("makes clash ids independent of lane and symbol order", () => {
    const x = clashId("R2", ["b", "a"], ["s2", "s1"]);
    const y = clashId("R2", ["a", "b"], ["s1", "s2"]);
    expect(x).toBe(y);
    expect(clashId("R1", ["a", "b"], ["s1", "s2"])).not.toBe(x);
  });
});

describe("schemas", () => {
  const sym = {
    id: "ts:src/a.ts#login",
    kind: "function",
    name: "login",
    qualifiedName: "login",
    file: "src/a.ts",
    range: { startLine: 1, endLine: 3 },
    exported: true,
    signatureHash: "0123456789abcdef",
    bodyHash: "fedcba9876543210",
  };

  it("accepts a valid symbol definition and rejects unknown kinds", () => {
    expect(SymbolDefSchema.parse(sym)).toEqual(sym);
    expect(() => SymbolDefSchema.parse({ ...sym, kind: "macro" })).toThrow();
  });

  it("parses a change set with special changes", () => {
    const cs = LaneChangeSetSchema.parse({
      laneId: "0123456789abcdef",
      baseCommit: "a".repeat(40),
      computedAt: "2026-11-25T00:00:00.000Z",
      files: [
        { path: "src/a.ts", status: "M", hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2 }] },
      ],
      symbolChanges: [
        {
          laneId: "0123456789abcdef",
          symbolId: sym.id,
          kind: "function",
          changeType: "signature_changed",
          exported: true,
          before: { signatureHash: "1", bodyHash: "2" },
          after: { signatureHash: "3", bodyHash: "2" },
        },
      ],
      referencesAdded: [
        {
          laneId: "0123456789abcdef",
          fromSymbolId: null,
          file: "src/b.ts",
          line: 4,
          targetName: "login",
          resolved: sym.id,
          confidence: 0.95,
        },
      ],
      special: [
        {
          kind: "migration",
          file: "db/migrations/0042_add.sql",
          seq: "0042",
          seqType: "number",
          tables: ["users"],
        },
        {
          kind: "dependency",
          file: "package.json",
          ecosystem: "npm",
          name: "react",
          before: "18.3.0",
          after: "19.0.0",
        },
        { kind: "lockfile", file: "pnpm-lock.yaml" },
        { kind: "env", file: ".env.example", name: "API_URL", valueHash: "abc" },
        { kind: "route", file: "src/app.ts", method: "GET", path: "/users/:id" },
      ],
    });
    expect(cs.special).toHaveLength(5);
  });

  it("rejects a confidence outside 0..1", () => {
    expect(() =>
      LaneChangeSetSchema.parse({
        laneId: "x",
        baseCommit: "y",
        computedAt: "z",
        files: [],
        symbolChanges: [],
        referencesAdded: [
          { laneId: "x", fromSymbolId: null, file: "f", line: 1, targetName: "t", confidence: 1.5 },
        ],
        special: [],
      }),
    ).toThrow();
  });

  it("validates claims with symbol or glob targets", () => {
    const base = {
      id: "c1",
      laneId: "l1",
      intent: "refactor auth",
      mode: "exclusive",
      createdAt: "2026-11-25T00:00:00.000Z",
      expiresAt: "2026-11-25T00:30:00.000Z",
    };
    expect(ClaimSchema.parse({ ...base, target: { type: "path", glob: "src/auth/**" } }).target.type).toBe(
      "path",
    );
    expect(ClaimSchema.parse({ ...base, target: { type: "symbol", symbolId: "ts:a#b" } }).target.type).toBe(
      "symbol",
    );
    expect(() => ClaimSchema.parse({ ...base, target: { type: "file", path: "x" } })).toThrow();
  });

  it("requires exactly two lanes on a clash", () => {
    const clash = {
      id: "x",
      rule: "R2",
      severity: "high",
      confidence: 0.95,
      lanes: ["a", "b"],
      symbols: [],
      files: [],
      summary: "s",
      detail: "d",
      suggestion: "g",
      firstSeenAt: "t",
      lastSeenAt: "t",
      state: "open",
    };
    expect(ClashSchema.parse(clash).lanes).toEqual(["a", "b"]);
    expect(() => ClashSchema.parse({ ...clash, lanes: ["a"] })).toThrow();
  });

  it("names all eleven rules", () => {
    expect(Object.keys(RULE_NAMES)).toEqual([
      "R1",
      "R2",
      "R3",
      "R4",
      "R5",
      "R6",
      "R7",
      "R8",
      "R9",
      "R10",
      "R11",
    ]);
    expect(RULE_NAMES.R11).toBe("CROSS_REPO_BREAK");
    expect(RULE_NAMES.R2).toBe("SIGNATURE_BREAK");
  });
});

describe("config", () => {
  it("fills defaults for an empty file", () => {
    const cfg = LanekeeperConfigSchema.parse({});
    expect(cfg).toEqual(DEFAULT_CONFIG);
    expect(cfg.mode).toBe("warn");
    expect(cfg.reportThreshold).toBe(0.6);
    expect(cfg.claims.defaultTtl).toBe("30m");
    expect(cfg.ci.maxPairs).toBe(6);
    expect(cfg.sync).toEqual({ enabled: false, hashedSymbols: false, shareIntents: false });
  });

  it("accepts the documented example and per-rule overrides", () => {
    const cfg = LanekeeperConfigSchema.parse({
      base: "origin/main",
      mode: "block",
      languages: "auto",
      ignore: ["**/*.generated.ts", "docs/**"],
      rules: { R1: { enabled: true }, R8: { enabled: true, severity: "warn" } },
      claims: { defaultTtl: "30m" },
      ci: { testCommand: "pnpm test", buildCommand: "pnpm build", maxPairs: 6 },
      sync: { enabled: false, hashedSymbols: false },
    });
    expect(cfg.rules.R8?.severity).toBe("warn");
    expect(cfg.base).toBe("origin/main");
  });

  it("takes per-model rates and the reported-usage opt-in under cost", () => {
    expect(DEFAULT_CONFIG.cost).toEqual({ pricing: {}, acceptReportedUsage: false });
    const rate = { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2.5 };
    const cfg = LanekeeperConfigSchema.parse({
      cost: { pricing: { "gpt-5": rate }, acceptReportedUsage: true },
    });
    expect(cfg.cost.pricing["gpt-5"]).toEqual(rate);
    expect(cfg.cost.acceptReportedUsage).toBe(true);
    // A rate must name all four prices, none negative, and nothing else.
    expect(() => LanekeeperConfigSchema.parse({ cost: { pricing: { m: { input: 1 } } } })).toThrow();
    expect(() =>
      LanekeeperConfigSchema.parse({ cost: { pricing: { m: { ...rate, input: -1 } } } }),
    ).toThrow();
    expect(() => LanekeeperConfigSchema.parse({ cost: { pricing: { m: { ...rate, extra: 1 } } } })).toThrow();
  });

  it("rejects unknown top-level keys and bad values", () => {
    expect(() => LanekeeperConfigSchema.parse({ mode: "deny" })).toThrow();
    expect(() => LanekeeperConfigSchema.parse({ colour: "red" })).toThrow();
    expect(() => LanekeeperConfigSchema.parse({ rules: { R12: { enabled: true } } })).toThrow();
    expect(() => LanekeeperConfigSchema.parse({ claims: { defaultTtl: "soon" } })).toThrow();
  });

  it("parses durations", () => {
    expect(parseDuration("30m")).toBe(30 * 60_000);
    expect(parseDuration("2h")).toBe(2 * 3_600_000);
    expect(parseDuration("45s")).toBe(45_000);
    expect(parseDuration("1d")).toBe(86_400_000);
    expect(parseDuration("90")).toBe(90 * 60_000);
    expect(() => parseDuration("abc")).toThrow();
  });
});

describe("canonicalJson", () => {
  it("sorts keys recursively and drops undefined", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: undefined } })).toBe(
      '{"a":{"d":[3,{"y":2,"z":1}]},"b":1}',
    );
    expect(canonicalJson([1, "x", null])).toBe('[1,"x",null]');
  });
});
