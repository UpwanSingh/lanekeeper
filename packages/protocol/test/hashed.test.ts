import { describe, expect, it } from "vitest";
import { createHasher, hmacSha256Hex, tokensIn, unhashDeep, unhashText } from "../src/hashed.ts";
import type { LaneChangeSet } from "../src/model.ts";

const KEY = "0f".repeat(32);

describe("hmacSha256Hex", () => {
  it("matches RFC 4231 test case 2", () => {
    const key = Array.from(new TextEncoder().encode("Jefe"), (b) => b.toString(16).padStart(2, "0")).join("");
    expect(hmacSha256Hex(key, "what do ya want for nothing?")).toBe(
      "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
    );
  });
});

describe("createHasher", () => {
  it("rejects a key that isn't 32+ bytes of hex", () => {
    expect(() => createHasher("short")).toThrow(/key/);
  });

  it("hashes each path segment and each part of a name, keyed and stable, and remembers the plain values", () => {
    const h = createHasher(KEY);
    const path = h.path("src/auth/login.ts");
    expect(path).toMatch(/^~[0-9a-f]{16}\/~[0-9a-f]{16}\/~[0-9a-f]{16}$/);
    expect(h.path("src/auth/login.ts")).toBe(path);
    expect(createHasher("1e".repeat(32)).path("src/auth/login.ts")).not.toBe(path);
    expect(h.path("src/other.ts").split("/")[0]).toBe(path.split("/")[0]); // same directory, same segment
    expect(h.name("Auth.login")).toMatch(/^~[0-9a-f]{16}\.~[0-9a-f]{16}$/);
    const id = h.symbolId("ts:src/auth/login.ts#Auth.login");
    expect(id).toBe(`ts:${path}#${h.name("Auth.login")}`);
    expect(h.symbolId("not a symbol id")).toMatch(/^~[0-9a-f]{16}$/);
    expect(unhashText(`${id} changed in ${path}`, h.dictionary)).toBe(
      "ts:src/auth/login.ts#Auth.login changed in src/auth/login.ts",
    );
    // A token nobody here knows stays as it is.
    expect(unhashText("~0123456789abcdef is new", h.dictionary)).toBe("~0123456789abcdef is new");
  });

  it("identifies the key by a fingerprint that is the same everywhere and reveals nothing of it", () => {
    const h = createHasher(KEY);
    expect(h.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(createHasher(KEY.toUpperCase()).fingerprint).toBe(h.fingerprint);
    expect(createHasher("1e".repeat(32)).fingerprint).not.toBe(h.fingerprint);
    expect(KEY).not.toContain(h.fingerprint);
  });

  it("keeps workspace roots plain wherever they are, so the rules can still scope routes by package", () => {
    const h = createHasher(KEY);
    expect(h.path("services/billing/app.ts")).toBe(`services/${h.token("billing")}/${h.token("app.ts")}`);
    expect(h.path("src/services/app.ts")).toBe(`${h.token("src")}/services/${h.token("app.ts")}`);
    expect(h.glob("packages/api/**")).toBe(`packages/${h.token("api")}/**`);
    // A glob and the paths it should match agree on every segment.
    expect(h.glob("**/packages/auth/**")).toBe(`**/packages/${h.token("auth")}/**`);
    expect(h.symbolId("ts:apps/web/x.ts#f")).toBe(`ts:${h.path("apps/web/x.ts")}#${h.token("f")}`);
  });

  it("keeps the # of a private member, which the rules read", () => {
    const h = createHasher(KEY);
    expect(h.name("Cart.#reset")).toBe(`${h.token("Cart")}.#${h.token("reset")}`);
    expect(h.name(h.name("Cart.#reset"))).toBe(h.name("Cart.#reset"));
    expect(unhashText(h.symbolId("ts:src/cart.ts#Cart.#reset"), h.dictionary)).toBe(
      "ts:src/cart.ts#Cart.#reset",
    );
  });

  it("lists the tokens added since a point, and finds the tokens in a value", () => {
    const h = createHasher(KEY);
    h.token("a");
    const since = h.dictionary.size;
    const b = h.token("b");
    h.token("a");
    expect(h.added(since)).toEqual([b]);
    expect([...tokensIn({ x: [`${b}/x`, 3], y: { z: h.token("a") } })].sort()).toEqual(
      [b, h.token("a")].sort(),
    );
  });

  it("hashes globs segment by segment, keeping whole-segment wildcards, and refuses partial ones", () => {
    const h = createHasher(KEY);
    expect(h.glob("src/**/*.ts")).toBeNull(); // "*.ts" mixes a wildcard with a name
    expect(h.glob("db/migrations/**")).toBe(`${h.path("db/migrations")}/**`);
    expect(h.glob("src/*/index.ts")).toBe(`${h.token("src")}/*/${h.token("index.ts")}`);
    expect(h.glob("src/auth*")).toBeNull();
  });

  it("hashes every name and path in a change set, leaving structure, hashes of code and numbers", () => {
    const h = createHasher(KEY);
    const cs: LaneChangeSet = {
      laneId: "lane-1",
      baseCommit: "b".repeat(40),
      computedAt: "2026-11-27T00:00:00.000Z",
      files: [
        {
          path: "src/auth.ts",
          status: "R",
          oldPath: "src/old.ts",
          hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 3 }],
          contentHash: "3b18e512dba79e4c8300dd08aeb37f8e728b8dad",
        },
      ],
      symbolChanges: [
        {
          laneId: "lane-1",
          symbolId: "ts:src/auth.ts#login",
          kind: "function",
          changeType: "signature_changed",
          renamedTo: "ts:src/auth.ts#signIn",
          exported: true,
          before: { signatureHash: "s1", bodyHash: "b1" },
          arityBefore: { min: 1, max: 1, keywords: ["customer_ssn"] },
          arityAfter: { min: 1, max: null, keywords: null },
        },
      ],
      referencesAdded: [
        {
          laneId: "lane-1",
          fromSymbolId: "ts:src/report.ts#report",
          file: "src/report.ts",
          line: 3,
          targetName: "login",
          resolved: "ts:src/auth.ts#login",
          confidence: 0.9,
          argCount: 1,
          keywords: ["remember"],
          usage: "call",
        },
      ],
      special: [
        {
          kind: "migration",
          file: "db/m/0002_users.sql",
          dir: "db/m",
          seq: "0002",
          seqType: "number",
          tables: ["users"],
        },
        {
          kind: "dependency",
          file: "package.json",
          ecosystem: "npm",
          name: "zod",
          before: "git+ssh://git@github.com/acme/secret-billing.git",
          after: "4.0.0",
        },
        { kind: "env", file: ".env.example", name: "API_KEY", valueHash: "v1" },
        { kind: "route", file: "src/routes.ts", method: "GET", path: "/users/:id" },
        { kind: "route", file: "src/routes.ts", method: "GET", path: "/files/*rest" },
        { kind: "lockfile", file: "pnpm-lock.yaml" },
      ],
    };
    const out = h.changeSet(cs);
    const text = JSON.stringify(out);
    for (const plain of [
      "auth",
      "login",
      "signIn",
      "report",
      "remember",
      "users",
      "zod",
      "API_KEY",
      "pnpm-lock",
      "routes",
      "customer_ssn",
      "secret-billing",
    ])
      expect(text).not.toContain(plain);
    expect(out.files[0]!.hunks).toEqual(cs.files[0]!.hunks);
    // The file's content hash is keyed: guesses can't be checked against it, but equal files still compare equal.
    expect(out.files[0]!.contentHash).toBe(h.token("3b18e512dba79e4c8300dd08aeb37f8e728b8dad"));
    expect(out.files[0]!.contentHash).not.toBe(cs.files[0]!.contentHash);
    expect(out.symbolChanges[0]).toMatchObject({
      kind: "function",
      changeType: "signature_changed",
      before: { signatureHash: "s1" },
      renamedTo: h.symbolId("ts:src/auth.ts#signIn"),
      arityBefore: { min: 1, max: 1, keywords: [h.token("customer_ssn")] },
      arityAfter: { min: 1, max: null, keywords: null },
    });
    expect(out.referencesAdded[0]!.resolved).toBe(out.symbolChanges[0]!.symbolId);
    expect(out.referencesAdded[0]).toMatchObject({ line: 3, argCount: 1, usage: "call", confidence: 0.9 });
    const [route, wildcard] = out.special.filter((s) => s.kind === "route") as { path: string }[];
    expect(route).toMatchObject({ method: "GET" });
    expect(route!.path).toMatch(/^\/~[0-9a-f]{16}\/:id$/); // route params stay as written
    expect(wildcard!.path).toMatch(/^\/~[0-9a-f]{16}\/\*rest$/);
    expect(out.special.find((s) => s.kind === "env")).toMatchObject({ valueHash: h.token("v1") });
    expect(out.special.find((s) => s.kind === "migration")).toMatchObject({ seq: "0002", seqType: "number" });
    expect(out.special.find((s) => s.kind === "dependency")).toMatchObject({
      ecosystem: "npm",
      after: h.token("4.0.0"),
    });
    // Hashing is idempotent on what is already hashed.
    expect(h.changeSet(out)).toEqual(out);
  });
});

describe("unhashDeep", () => {
  it("turns a hashed change set back into names wherever the dictionary knows them", () => {
    const sender = createHasher(KEY);
    const receiver = createHasher(KEY);
    const cs: LaneChangeSet = {
      laneId: "l",
      baseCommit: "b",
      computedAt: "t",
      files: [{ path: "src/auth.ts", status: "M", hunks: [] }],
      symbolChanges: [
        {
          laneId: "l",
          symbolId: "ts:src/auth.ts#login",
          kind: "function",
          changeType: "signature_changed",
          exported: true,
        },
      ],
      referencesAdded: [],
      special: [{ kind: "env", file: "src/secret-only-there.ts", name: "SECRET_ONLY_THERE" }],
    };
    const wire = sender.changeSet(cs);
    // The receiver mentions login in src/auth.ts itself (a call it added), so those names come back.
    receiver.symbolId("ts:src/auth.ts#login");
    const back = unhashDeep(wire, receiver.dictionary);
    expect(back.files[0]!.path).toBe("src/auth.ts");
    expect(back.symbolChanges[0]!.symbolId).toBe("ts:src/auth.ts#login");
    // Names only the sender has stay hashed.
    expect(JSON.stringify(back.special)).not.toContain("SECRET_ONLY_THERE");
    expect(back.files[0]!.hunks).toEqual([]);
  });

  it("hashes the names of required parameters, keeping a positional-only one's empty name", () => {
    const h = createHasher("ab".repeat(32));
    const cs = h.changeSet({
      laneId: "l",
      baseCommit: "b".repeat(40),
      computedAt: "t",
      files: [],
      symbolChanges: [
        {
          laneId: "l",
          symbolId: "py:a.py#login",
          kind: "function",
          changeType: "signature_changed",
          exported: true,
          arityAfter: {
            min: 2,
            max: 2,
            keywords: ["user", "code"],
            requiredPositional: ["", "code"],
            requiredKeywords: ["otp"],
          },
        },
      ],
      referencesAdded: [],
      special: [],
    });
    expect(cs.symbolChanges[0]!.arityAfter).toEqual({
      min: 2,
      max: 2,
      keywords: [h.token("user"), h.token("code")],
      requiredPositional: ["", h.token("code")],
      requiredKeywords: [h.token("otp")],
    });
  });
});
