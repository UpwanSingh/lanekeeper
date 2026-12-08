// R11 (ADR 0037): a lane's change to a public symbol that another repository of the org uses. Removed or renamed
// names and calls the new arity rejects are high; a shape change is warn; an additive change raises nothing; a
// consumer pinned to another major version gets warn at lower confidence.
import type { Clash, ConsumerUse, LaneChangeSet, ProducedPackage, SymbolChange } from "@lanekeeper/protocol";
import { DEFAULT_CONFIG } from "@lanekeeper/protocol";
import { describe, expect, it } from "vitest";
import { type CrossRepoSurface, crossRepoClashes, rulesConfigFrom } from "../src/index.ts";

const NOW = "2026-12-08T12:00:00.000Z";
const LOGIN = "ts:src/login.ts#login";
const CLIENT = "ts:src/client.ts#Client";
const OPTS = "ts:src/types.ts#Opts";
const CONFIG = rulesConfigFrom(DEFAULT_CONFIG);

const cs = (symbolChanges: SymbolChange[], laneId = "lane-a"): LaneChangeSet => ({
  laneId,
  baseCommit: "b".repeat(40),
  computedAt: NOW,
  files: [],
  symbolChanges,
  referencesAdded: [],
  special: [],
});

const change = (
  symbolId: string,
  changeType: SymbolChange["changeType"],
  extra: Partial<SymbolChange> = {},
): SymbolChange => ({ laneId: "lane-a", symbolId, kind: "function", changeType, exported: true, ...extra });

const auth: ProducedPackage = {
  name: "@acme/auth",
  language: "ts",
  version: "2.1.0",
  symbols: [
    { name: "login", id: LOGIN, kind: "function", entry: ".", arity: { min: 1, max: 1 } },
    { name: "Client", id: CLIENT, kind: "class", entry: "./server" },
    { name: "Opts", id: OPTS, kind: "interface", entry: "." },
    { name: "noId", kind: "function", entry: "." },
  ],
};

const use = (symbol: string, extra: Partial<ConsumerUse> = {}): ConsumerUse => ({
  package: "@acme/auth",
  entry: ".",
  symbol,
  usage: "call",
  count: 4,
  paths: ["src/a.ts", "src/b.ts"],
  range: "^2.0.0",
  ...extra,
});

const surface = (uses: ConsumerUse[], produces: ProducedPackage[] = [auth]): CrossRepoSurface => ({
  produces,
  consumers: [
    { repoId: "r-web", displayName: "acme/web", baseCommittedAt: "2026-12-03T09:00:00.000Z", uses },
  ],
});

const run = (changes: SymbolChange[], s: CrossRepoSurface, previous?: Clash[], config = CONFIG) =>
  crossRepoClashes([cs(changes)], s, config, { now: NOW, ...(previous ? { previous } : {}) });

describe("R11", () => {
  it("is high when a public symbol another repository calls is removed, and names that repository", () => {
    const [c, ...rest] = run(
      [change(LOGIN, "removed")],
      surface([use("login", { argCounts: { min: 1, max: 1 } })]),
    );
    expect(rest).toEqual([]);
    expect(c).toMatchObject({
      rule: "R11",
      severity: "high",
      confidence: 0.9,
      lanes: ["lane-a", "repo:r-web"],
      symbols: [LOGIN],
      files: ["src/login.ts"],
      summary: "Changing login breaks 4 uses in acme/web",
      state: "open",
      firstSeenAt: NOW,
      locations: [
        { laneId: "repo:r-web", file: "src/a.ts" },
        { laneId: "repo:r-web", file: "src/b.ts" },
      ],
    });
    expect(c!.detail).toBe(
      "@acme/auth's login is removed; acme/web uses it 4 times (src/a.ts, src/b.ts). acme/web's imports as of 3 Dec.",
    );
    expect(c!.suggestion).toContain("change acme/web in step");
    expect(
      run([change(LOGIN, "renamed", { renamedTo: "signIn" })], surface([use("login")]))[0]?.severity,
    ).toBe("high");
  });

  it("checks a signature change against the argument counts and keywords the consumer passes", () => {
    const narrowed = change(LOGIN, "signature_changed", {
      arityBefore: { min: 1, max: 1 },
      arityAfter: { min: 2, max: 2 },
    });
    expect(run([narrowed], surface([use("login", { argCounts: { min: 1, max: 1 } })]))[0]?.severity).toBe(
      "high",
    );
    // Calls with too many arguments for the new maximum break too; a variadic one accepts them.
    const capped = change(LOGIN, "signature_changed", { arityAfter: { min: 0, max: 1 } });
    expect(run([capped], surface([use("login", { argCounts: { min: 2, max: 2 } })]))).toHaveLength(1);
    const variadic = change(LOGIN, "signature_changed", { arityAfter: { min: 0, max: null } });
    expect(run([variadic], surface([use("login", { argCounts: { min: 2, max: 5 } })]))).toEqual([]);
    // A keyword the new signature doesn't accept (Python).
    const keywords = change(LOGIN, "signature_changed", {
      arityAfter: { min: 1, max: 2, keywords: ["user"] },
    });
    expect(
      run([keywords], surface([use("login", { argCounts: { min: 1, max: 1 }, keywords: ["remember"] })]))[0]
        ?.severity,
    ).toBe("high");
    expect(
      run([keywords], surface([use("login", { argCounts: { min: 1, max: 1 }, keywords: ["user"] })])),
    ).toEqual([]);
  });

  it("is high when Python calls leave a new required parameter unfilled by position and by name", () => {
    const PY = "py:acme_auth/session.py#login";
    const py: ProducedPackage = {
      name: "acme_auth",
      language: "py",
      symbols: [{ name: "login", id: PY, kind: "function", entry: "." }],
    };
    const gainsCode = change(PY, "signature_changed", {
      arityBefore: { min: 1, max: 2, keywords: ["user", "remember"], requiredPositional: ["user"] },
      arityAfter: {
        min: 2,
        max: 3,
        keywords: ["user", "code", "remember"],
        requiredPositional: ["user", "code"],
      },
    });
    const call = (extra: Partial<ConsumerUse>) =>
      run(
        [gainsCode],
        surface(
          [
            use("login", {
              package: "acme_auth",
              argCounts: { min: 2, max: 2 },
              positional: { min: 1, max: 1 },
              ...extra,
            }),
          ],
          [py],
        ),
      )[0]?.severity;
    // login("sam", remember=True): the count fits, but `code` is filled neither by position nor by name.
    expect(call({ keywords: ["remember"] })).toBe("high");
    // Some call names it: the one passing one positional argument may be that one, so nothing is claimed.
    expect(call({ keywords: ["code", "remember"] })).toBeUndefined();
    // Every call passes two by position: `code` is filled.
    expect(call({ positional: { min: 2, max: 2 } })).toBeUndefined();
    // A required keyword-only parameter no call names.
    const otp = change(PY, "signature_changed", {
      arityAfter: { min: 2, max: 3, keywords: ["user", "remember", "otp"], requiredKeywords: ["otp"] },
    });
    expect(
      run(
        [otp],
        surface(
          [
            use("login", {
              package: "acme_auth",
              argCounts: { min: 2, max: 2 },
              positional: { min: 1, max: 1 },
              keywords: ["remember"],
            }),
          ],
          [py],
        ),
      )[0]?.severity,
    ).toBe("high");
    // A positional-only one can't be named.
    const positionalOnly = change(PY, "signature_changed", {
      arityAfter: { min: 2, max: 2, keywords: [], requiredPositional: ["", ""] },
    });
    expect(
      run(
        [positionalOnly],
        surface(
          [
            use("login", {
              package: "acme_auth",
              argCounts: { min: 2, max: 2 },
              positional: { min: 1, max: 1 },
            }),
          ],
          [py],
        ),
      )[0]?.severity,
    ).toBe("high");
  });

  it("without argument counts, warns when old calls may not fit, and stays quiet when they all do", () => {
    const narrowed = change(LOGIN, "signature_changed", {
      arityBefore: { min: 1, max: 1 },
      arityAfter: { min: 2, max: 2 },
    });
    expect(run([narrowed], surface([use("login")]))[0]).toMatchObject({ severity: "warn", confidence: 0.75 });
    const widened = change(LOGIN, "signature_changed", {
      arityBefore: { min: 1, max: 1 },
      arityAfter: { min: 1, max: 2 },
    });
    expect(run([widened], surface([use("login")]))).toEqual([]);
    // A function passed around rather than called: its arity alone doesn't say it breaks.
    expect(run([narrowed], surface([use("login", { usage: "identifier" })]))).toEqual([]);
  });

  it("warns on a shape change of a type or class, and says nothing about an additive one", () => {
    const reshaped = change(OPTS, "signature_changed", { kind: "interface" });
    expect(run([reshaped], surface([use("Opts", { usage: "type" })]))[0]).toMatchObject({
      severity: "warn",
      symbols: [OPTS],
    });
    expect(run([{ ...reshaped, additive: true }], surface([use("Opts", { usage: "type" })]))).toEqual([]);
    // A class constructor's arity is checked against `new` calls.
    const ctor = change(CLIENT, "signature_changed", { kind: "class", arityAfter: { min: 2, max: 2 } });
    expect(
      run(
        [ctor],
        surface([use("Client", { entry: "./server", usage: "new", argCounts: { min: 0, max: 0 } })]),
      )[0]?.severity,
    ).toBe("high");
  });

  it("ignores body changes, internal symbols, other entries and packages, and silenced changes", () => {
    const s = surface([use("login")]);
    expect(run([change(LOGIN, "body_changed")], s)).toEqual([]);
    expect(run([change("ts:src/internal.ts#login", "removed")], s)).toEqual([]);
    expect(run([change(LOGIN, "removed")], surface([use("login", { entry: "./server" })]))).toEqual([]);
    expect(run([change(LOGIN, "removed")], surface([use("login", { package: "@acme/other" })]))).toEqual([]);
    expect(run([change(LOGIN, "removed", { suppressedRules: ["R11"] })], s)).toEqual([]);
    expect(run([change(LOGIN, "removed", { suppressedRules: ["*"] })], s)).toEqual([]);
    expect(run([change(LOGIN, "removed")], { produces: [auth], consumers: [] })).toEqual([]);
    expect(
      run([change(LOGIN, "removed")], surface([use("login")], [{ ...auth, symbols: [auth.symbols[3]!] }])),
    ).toEqual([]);
  });

  it("warns at lower confidence for a consumer pinned to another major version, and says so", () => {
    const [c] = run([change(LOGIN, "removed")], surface([use("login", { range: "^1.4.0" })]));
    expect(c).toMatchObject({ severity: "warn", confidence: 0.6 });
    expect(c!.detail).toContain("It asks for ^1.4.0, another major version than 2.1.0");
    // Ranges that can't be read as one major, and unversioned packages, count as matching.
    for (const range of [">=1.0.0", "*", "workspace:*", "1.0.0 - 3.0.0"])
      expect(run([change(LOGIN, "removed")], surface([use("login", { range })]))[0]?.severity).toBe("high");
    const { version: _, ...unversioned } = auth;
    expect(
      run([change(LOGIN, "removed")], surface([use("login", { range: "^1.0.0" })], [unversioned]))[0]
        ?.severity,
    ).toBe("high");
    const noRange = use("login");
    delete noRange.range;
    expect(run([change(LOGIN, "removed")], surface([noRange]))[0]?.severity).toBe("high");
  });

  it("follows the config: off, a severity override, and the report threshold", () => {
    const s = surface([use("login")]);
    expect(
      run([change(LOGIN, "removed")], s, undefined, { ...CONFIG, rules: { R11: { enabled: false } } }),
    ).toEqual([]);
    expect(
      run([change(LOGIN, "removed")], s, undefined, {
        ...CONFIG,
        rules: { R11: { enabled: true, severity: "info" } },
      })[0]?.severity,
    ).toBe("info");
    expect(
      run([change(LOGIN, "removed")], surface([use("login", { range: "^1.0.0" })]), undefined, {
        ...CONFIG,
        reportThreshold: 0.7,
      }),
    ).toEqual([]);
  });

  it("keeps when it was first seen, and an acknowledgement until the inputs change", () => {
    const s = surface([use("login", { argCounts: { min: 1, max: 1 } })]);
    const [first] = run([change(LOGIN, "removed")], s);
    const later = (prev: Clash) =>
      crossRepoClashes([cs([change(LOGIN, "removed")])], s, CONFIG, {
        now: "2026-12-09T00:00:00.000Z",
        previous: [prev],
      })[0]!;
    expect(later({ ...first!, state: "acknowledged" })).toMatchObject({
      firstSeenAt: NOW,
      state: "acknowledged",
    });
    expect(later({ ...first!, state: "suppressed" }).state).toBe("suppressed");
    expect(later({ ...first!, state: "acknowledged", fingerprint: "other" }).state).toBe("open");
  });

  it("makes one clash per lane and consuming repository, worst first, naming every broken symbol", () => {
    const s: CrossRepoSurface = {
      produces: [auth],
      consumers: [
        {
          repoId: "r-web",
          displayName: "acme/web",
          baseCommittedAt: NOW,
          uses: [use("login"), use("Opts", { usage: "type" })],
        },
        {
          repoId: "r-billing",
          displayName: "acme/billing",
          baseCommittedAt: NOW,
          uses: [use("Opts", { usage: "type", count: 1, paths: ["x.ts"] })],
        },
      ],
    };
    const out = crossRepoClashes(
      [
        cs([change(LOGIN, "removed"), change(OPTS, "signature_changed", { kind: "interface" })]),
        cs([], "lane-b"),
      ],
      s,
      CONFIG,
      { now: NOW },
    );
    expect(out.map((c) => [c.lanes[1], c.severity, c.symbols])).toEqual([
      ["repo:r-web", "high", [LOGIN, OPTS]],
      ["repo:r-billing", "warn", [OPTS]],
    ]);
    expect(out[0]!.summary).toBe("Changing login, Opts breaks 8 uses in acme/web");
    expect(out[1]!.summary).toBe("Changing Opts breaks 1 use in acme/billing");
    expect(out[1]!.detail).toContain("uses it 1 time");
  });

  it("orders clashes of equal severity by confidence, then by id", () => {
    const consumer = (repoId: string, range: string) => ({
      repoId,
      displayName: repoId,
      baseCommittedAt: NOW,
      uses: [use("Opts", { usage: "type" as const, range })],
    });
    const s: CrossRepoSurface = {
      produces: [auth],
      consumers: [consumer("c", "^2.0.0"), consumer("a", "^1.0.0"), consumer("b", "^2.0.0")],
    };
    const out = crossRepoClashes(
      [cs([change(OPTS, "signature_changed", { kind: "interface" })])],
      s,
      CONFIG,
      {
        now: NOW,
      },
    );
    expect(out.map((c) => [c.lanes[1], c.confidence])).toEqual([
      ...[
        ["repo:b", 0.75],
        ["repo:c", 0.75],
      ].sort((x, y) =>
        out.find((c) => c.lanes[1] === x[0])!.id < out.find((c) => c.lanes[1] === y[0])!.id ? -1 : 1,
      ),
      ["repo:a", 0.6],
    ]);
  });
});
