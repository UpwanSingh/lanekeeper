import { describe, expect, it } from "vitest";
import { evaluateCi, evaluateEdit, type PolicyEditContext, parsePolicy } from "../src/policy/index.ts";

const policy = (yaml: object) => parsePolicy(yaml).policy;

const base: PolicyEditContext = {
  file: "src/app.ts",
  agentKind: "claude-code",
  laneId: "A",
  heldClaims: [],
  lanes: [{ laneId: "A", files: ["src/app.ts"] }],
};

describe("parsePolicy", () => {
  it("accepts the documented example and defaults the version", () => {
    const { policy, error } = parsePolicy({
      rules: [
        { id: "protect-migrations", match: { paths: ["db/migrations/**"] }, require: { claim: "exclusive" } },
        { id: "no-secrets", match: { paths: ["**/.env*"] }, effect: "deny", message: "Ask a human." },
        { id: "one-on-auth", match: { paths: ["src/auth/**"] }, limit: { concurrentLanes: 1 } },
        { id: "combined", ci: { requireCombinedCheck: true } },
      ],
      owners: { from: "CODEOWNERS" },
    });
    expect(error).toBeNull();
    expect(policy.version).toBe(1);
    expect(policy.rules).toHaveLength(4);
  });

  it("fails closed on a malformed policy: no rules, an error to report", () => {
    const { policy, error } = parsePolicy({ rules: [{ match: { paths: ["x"] } }] });
    expect(policy.rules).toEqual([]);
    expect(error).toMatch(/id/);
  });

  it("rejects a rule that says nothing (no effect, require, limit or ci)", () => {
    const { error } = parsePolicy({ rules: [{ id: "empty", match: { paths: ["x/**"] } }] });
    expect(error).toMatch(/a rule needs an effect, require, limit or ci/);
  });
});

describe("evaluateEdit", () => {
  it("denies an edit a deny rule matches, with the rule's message", () => {
    const p = policy({
      rules: [{ id: "no-secrets", match: { paths: ["**/.env*"] }, effect: "deny", message: "Ask a human." }],
    });
    const d = evaluateEdit(p, { ...base, file: "infra/.env.prod" });
    expect(d).toEqual([{ ruleId: "no-secrets", effect: "deny", message: "Ask a human." }]);
    // A path the rule doesn't match is untouched.
    expect(evaluateEdit(p, { ...base, file: "src/app.ts" })).toEqual([]);
  });

  it("only applies to the listed agent kinds", () => {
    const p = policy({
      rules: [
        {
          id: "no-agent-secrets",
          match: { paths: ["**/.env*"] },
          agents: { kinds: ["claude-code", "cursor"] },
          effect: "deny",
        },
      ],
    });
    expect(evaluateEdit(p, { ...base, file: ".env", agentKind: "claude-code" })).toHaveLength(1);
    expect(evaluateEdit(p, { ...base, file: ".env", agentKind: "human" })).toEqual([]);
  });

  it("requires a covering claim of at least the named mode, else denies", () => {
    const p = policy({
      rules: [{ id: "protect", match: { paths: ["db/migrations/**"] }, require: { claim: "exclusive" } }],
    });
    const edit = { ...base, file: "db/migrations/001.sql" };
    // No claim: denied.
    expect(evaluateEdit(p, edit)).toMatchObject([{ ruleId: "protect", effect: "deny" }]);
    // A soft claim doesn't meet an exclusive requirement.
    expect(
      evaluateEdit(p, {
        ...edit,
        heldClaims: [{ mode: "soft", target: { type: "path", glob: "db/migrations/**" } }],
      }),
    ).toHaveLength(1);
    // An exclusive claim covering the file satisfies it.
    expect(
      evaluateEdit(p, {
        ...edit,
        heldClaims: [{ mode: "exclusive", target: { type: "path", glob: "db/**" } }],
      }),
    ).toEqual([]);
    // A symbol claim in the same file also covers it.
    expect(
      evaluateEdit(p, {
        ...edit,
        heldClaims: [
          { mode: "exclusive", target: { type: "symbol", symbolId: "sql:db/migrations/001.sql#up" } },
        ],
      }),
    ).toEqual([]);
  });

  it("warns when more lanes touch a limited area than allowed, counting the editing lane", () => {
    const p = policy({
      rules: [{ id: "one-on-auth", match: { paths: ["src/auth/**"] }, limit: { concurrentLanes: 1 } }],
    });
    const edit = {
      ...base,
      file: "src/auth/login.ts",
      laneId: "A",
      lanes: [
        { laneId: "A", files: ["src/auth/login.ts"] },
        { laneId: "B", files: ["src/auth/session.ts"] },
      ],
    };
    expect(evaluateEdit(p, edit)).toMatchObject([{ ruleId: "one-on-auth", effect: "warn" }]);
    // Within the limit (only this lane): fine.
    expect(evaluateEdit(p, { ...edit, lanes: [{ laneId: "A", files: ["src/auth/login.ts"] }] })).toEqual([]);
  });

  it("an explicit effect overrides a limit rule's default warn", () => {
    const p = policy({
      rules: [
        { id: "solo", match: { paths: ["src/auth/**"] }, limit: { concurrentLanes: 1 }, effect: "deny" },
      ],
    });
    const d = evaluateEdit(p, {
      ...base,
      file: "src/auth/login.ts",
      lanes: [
        { laneId: "A", files: ["src/auth/login.ts"] },
        { laneId: "B", files: ["src/auth/x.ts"] },
      ],
    });
    expect(d).toMatchObject([{ ruleId: "solo", effect: "deny" }]);
  });

  it("matches on symbol globs too", () => {
    const p = policy({
      rules: [{ id: "routes", match: { symbols: ["ts:src/routes.ts#*"] }, effect: "warn" }],
    });
    expect(
      evaluateEdit(p, { ...base, file: "src/routes.ts", symbolId: "ts:src/routes.ts#handler" }),
    ).toHaveLength(1);
    expect(evaluateEdit(p, { ...base, file: "src/other.ts", symbolId: "ts:src/other.ts#x" })).toEqual([]);
  });

  it("a symbol claim only covers a symbol-targeted edit when it names the same symbol", () => {
    const p = policy({
      rules: [{ id: "protect", match: { symbols: ["ts:db/schema.ts#*"] }, require: { claim: "exclusive" } }],
    });
    const edit = { ...base, file: "db/schema.ts", symbolId: "ts:db/schema.ts#Billing" };
    // A claim on a different symbol in the same file is not enough.
    expect(
      evaluateEdit(p, {
        ...edit,
        heldClaims: [
          {
            mode: "exclusive" as const,
            target: { type: "symbol" as const, symbolId: "ts:db/schema.ts#UserTable" },
          },
        ],
      }),
    ).toMatchObject([{ ruleId: "protect", effect: "deny" }]);
    // The exact symbol covers it.
    expect(
      evaluateEdit(p, {
        ...edit,
        heldClaims: [
          {
            mode: "exclusive" as const,
            target: { type: "symbol" as const, symbolId: "ts:db/schema.ts#Billing" },
          },
        ],
      }),
    ).toEqual([]);
    // A path claim over the file still covers (people usually claim with globs).
    expect(
      evaluateEdit(p, {
        ...edit,
        heldClaims: [{ mode: "exclusive" as const, target: { type: "path" as const, glob: "db/**" } }],
      }),
    ).toEqual([]);
  });

  it("counts a lane as touching a symbol-match limit rule when it edits the symbol's file", () => {
    const p = policy({
      rules: [
        { id: "one-on-routes", match: { symbols: ["ts:src/routes.ts#*"] }, limit: { concurrentLanes: 1 } },
      ],
    });
    const d = evaluateEdit(p, {
      ...base,
      file: "src/routes.ts",
      symbolId: "ts:src/routes.ts#handler",
      laneId: "A",
      lanes: [
        { laneId: "A", files: ["src/routes.ts"] },
        { laneId: "B", files: ["src/routes.ts", "src/other.ts"] },
      ],
    });
    expect(d).toMatchObject([{ ruleId: "one-on-routes", effect: "warn" }]);
  });

  it("ci-only rules never fire on edits", () => {
    const p = policy({ rules: [{ id: "combined", ci: { requireCombinedCheck: true } }] });
    expect(evaluateEdit(p, { ...base, file: "anything.ts" })).toEqual([]);
  });
});

describe("evaluateCi", () => {
  it("requires a combined check when any ci rule asks for one", () => {
    const p = policy({ rules: [{ id: "combined", ci: { requireCombinedCheck: true } }] });
    expect(evaluateCi(p)).toEqual({ requireCombinedCheck: true, rules: ["combined"] });
    expect(evaluateCi(policy({ rules: [] }))).toEqual({ requireCombinedCheck: false, rules: [] });
  });
});
