import { describe, expect, it } from "vitest";
import {
  approvalRules,
  evaluateCi,
  evaluateEdit,
  evaluateSpend,
  type PolicyEditContext,
  parsePolicy,
} from "../src/policy/index.ts";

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

  it("rejects a rule that says nothing (no effect, require, limit, ci or budget)", () => {
    const { error } = parsePolicy({ rules: [{ id: "empty", match: { paths: ["x/**"] } }] });
    expect(error).toMatch(/a rule needs an effect, require, limit, ci or budget/);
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

describe("approvalRules", () => {
  const p = policy({
    rules: [
      { id: "payments-review", match: { paths: ["src/payments/**"] }, ci: { requireApproval: true } },
      { id: "auth-api", match: { symbols: ["ts:src/auth.ts#*"] }, ci: { requireApproval: true } },
      { id: "combined", ci: { requireCombinedCheck: true } },
      { id: "no-secrets", match: { paths: ["src/payments/**"] }, effect: "deny" },
    ],
  });

  it("names the rules whose paths or symbols a change touches, in rule order", () => {
    expect(approvalRules(p, { files: ["src/payments/charge.ts", "README.md"], symbols: [] })).toEqual([
      "payments-review",
    ]);
    expect(
      approvalRules(p, { files: ["src/auth.ts", "src/payments/x.ts"], symbols: ["ts:src/auth.ts#login"] }),
    ).toEqual(["payments-review", "auth-api"]);
    expect(approvalRules(p, { files: ["docs/a.md"], symbols: [] })).toEqual([]);
  });

  it("applies a rule without a match to every change, and never needs approval for an empty one", () => {
    const all = policy({ rules: [{ id: "always", ci: { requireApproval: true } }] });
    expect(approvalRules(all, { files: ["x.ts"], symbols: [] })).toEqual(["always"]);
    expect(approvalRules(all, { files: [], symbols: [] })).toEqual([]);
  });

  it("is a ci clause: it never decides an edit, and a combined-check rule stays as it was", () => {
    expect(evaluateEdit(p, { ...base, file: "src/payments/charge.ts" }).map((d) => d.ruleId)).toEqual([
      "no-secrets",
    ]);
    expect(evaluateCi(p)).toEqual({ requireCombinedCheck: true, rules: ["combined"] });
  });
});

describe("default messages and edge matches", () => {
  it("explains a missing claim, a lane limit and a plain effect when the rule has no message", () => {
    const p = policy({
      rules: [
        { id: "need-excl", match: { paths: ["src/**"] }, require: { claim: "exclusive" } },
        { id: "need-soft", match: { paths: ["src/**"] }, require: { claim: "soft" }, effect: "warn" },
        { id: "one-lane", match: { paths: ["src/**"] }, limit: { concurrentLanes: 1 } },
        { id: "two-lanes", match: { paths: ["src/**"] }, limit: { concurrentLanes: 2 } },
        { id: "flag", match: { paths: ["src/**"] }, effect: "warn" },
        { id: "block", match: { paths: ["src/**"] }, effect: "deny" },
      ],
    });
    const decisions = evaluateEdit(p, {
      ...base,
      lanes: [
        { laneId: "A", files: ["src/app.ts"] },
        { laneId: "B", files: ["src/other.ts"] },
        { laneId: "C", files: ["src/x.ts"] },
      ],
    });
    expect(Object.fromEntries(decisions.map((d) => [d.ruleId, d.message]))).toEqual({
      "need-excl": "This path needs an exclusive claim before editing.",
      "need-soft": "This path needs a soft claim before editing.",
      "one-lane": "This area allows 1 lane at a time; 3 are editing it.",
      "two-lanes": "This area allows 2 lanes at a time; 3 are editing it.",
      flag: "This edit is flagged by repository policy.",
      block: "This edit is blocked by repository policy.",
    });
  });

  it("counts lanes for a limit with no match, or a symbol glob, by the files they edit", () => {
    const anywhere = policy({ rules: [{ id: "solo", limit: { concurrentLanes: 1 } }] });
    const two = {
      ...base,
      lanes: [
        { laneId: "A", files: ["a.ts"] },
        { laneId: "B", files: ["b.ts"] },
      ],
    };
    expect(evaluateEdit(anywhere, two).map((d) => d.ruleId)).toEqual(["solo"]);
    const bySymbol = policy({
      rules: [
        {
          id: "login",
          match: { symbols: ["ts:src/auth.ts#login", "not-a-symbol-glob"] },
          limit: { concurrentLanes: 1 },
        },
      ],
    });
    const ctx = {
      ...base,
      file: "src/auth.ts",
      symbolId: "ts:src/auth.ts#login",
      lanes: [
        { laneId: "A", files: ["src/auth.ts"] },
        { laneId: "B", files: ["src/auth.ts"] },
      ],
    };
    expect(evaluateEdit(bySymbol, ctx).map((d) => d.ruleId)).toEqual(["login"]);
    // Lane B edits another file: only this lane touches login's file.
    expect(evaluateEdit(bySymbol, { ...ctx, lanes: [{ laneId: "B", files: ["src/app.ts"] }] })).toEqual([]);
  });
});

describe("claims and empty matches", () => {
  it("lets a symbol claim cover a whole-file edit of its file, and an empty match select every path", () => {
    const p = policy({
      rules: [{ id: "claim-first", match: { paths: ["src/**"] }, require: { claim: "soft" } }],
    });
    const held = [
      { target: { type: "symbol" as const, symbolId: "ts:src/app.ts#main" }, mode: "soft" as const },
    ];
    expect(evaluateEdit(p, { ...base, heldClaims: held })).toEqual([]);
    const empty = policy({ rules: [{ id: "solo", match: {}, limit: { concurrentLanes: 1 } }] });
    const two = {
      ...base,
      lanes: [
        { laneId: "A", files: ["a.ts"] },
        { laneId: "B", files: ["b.ts"] },
      ],
    };
    expect(evaluateEdit(empty, two).map((d) => d.ruleId)).toEqual(["solo"]);
  });
});

describe("what doesn't count", () => {
  it("ignores a claim with a malformed symbol id, and lanes outside a path-only limit", () => {
    const p = policy({
      rules: [{ id: "claim-first", match: { paths: ["src/**"] }, require: { claim: "soft" } }],
    });
    const bad = [{ target: { type: "symbol" as const, symbolId: "not-a-symbol-id" }, mode: "soft" as const }];
    expect(evaluateEdit(p, { ...base, heldClaims: bad }).map((d) => d.ruleId)).toEqual(["claim-first"]);
    const limit = policy({
      rules: [{ id: "solo", match: { paths: ["src/**"] }, limit: { concurrentLanes: 1 } }],
    });
    const elsewhere = { ...base, lanes: [{ laneId: "B", files: ["docs/readme.md"] }] };
    expect(evaluateEdit(limit, elsewhere)).toEqual([]);
  });
});

describe("parsePolicy inputs", () => {
  it("reads an absent policy as empty, and names the root when the whole file is the wrong shape", () => {
    expect(parsePolicy(undefined)).toEqual({ policy: { version: 1, rules: [] }, error: null });
    expect(parsePolicy("just a string").error).toMatch(/^\(root\): /);
  });
});

describe("evaluateSpend (budgets that act)", () => {
  const p = policy({
    rules: [
      { id: "session-cap", budget: { session: 5 }, message: "Stop and ask: this session is over budget." },
      {
        id: "daily-claude",
        agents: { kinds: ["claude-code"] },
        budget: { laneDay: 20, agentDay: 50 },
        effect: "deny",
      },
      { id: "no-secrets", match: { paths: ["**/.env*"] }, effect: "deny" },
    ],
  });
  const spent = (session: number, laneDay = 0, agentDay = 0) => ({ session, laneDay, agentDay });

  it("warns when a session goes over its cap, with the rule's own message", () => {
    expect(evaluateSpend(p, { agentKind: "cursor", spent: spent(4.99) })).toEqual([]);
    expect(evaluateSpend(p, { agentKind: "cursor", spent: spent(5.01) })).toEqual([
      { ruleId: "session-cap", effect: "warn", message: "Stop and ask: this session is over budget." },
    ]);
  });

  it("applies daily caps per lane and per agent kind, to the listed agents only, with the rule's effect", () => {
    expect(evaluateSpend(p, { agentKind: "cursor", spent: spent(0, 25, 60) })).toEqual([]);
    expect(evaluateSpend(p, { agentKind: "claude-code", spent: spent(0, 21, 0) })).toEqual([
      {
        ruleId: "daily-claude",
        effect: "deny",
        message: "This lane has spent $21.00 today; the policy allows $20.00 a day.",
      },
    ]);
    expect(evaluateSpend(p, { agentKind: "claude-code", spent: spent(0, 1, 51) })).toEqual([
      {
        ruleId: "daily-claude",
        effect: "deny",
        message:
          "claude-code agents have spent $51.00 today in this repository; the policy allows $50.00 a day.",
      },
    ]);
    expect(evaluateSpend(p, { agentKind: "cursor", spent: spent(6) })[0]?.message).toBe(
      "Stop and ask: this session is over budget.",
    );
  });

  it("explains a session cap without a message, and leaves budget rules out of edit decisions", () => {
    const bare = policy({ rules: [{ id: "cap", budget: { session: 1 } }] });
    expect(evaluateSpend(bare, { agentKind: "codex", spent: spent(2) })).toEqual([
      {
        ruleId: "cap",
        effect: "warn",
        message: "This session has spent $2.00; the policy allows $1.00 a session.",
      },
    ]);
    expect(evaluateEdit(bare, { ...base, file: "src/app.ts" })).toEqual([]);
    expect(parsePolicy({ rules: [{ id: "empty-budget", budget: {} }] }).error).toMatch(
      /a budget names a cap/,
    );
  });
});
