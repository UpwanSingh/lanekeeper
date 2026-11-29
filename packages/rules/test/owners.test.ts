import { describe, expect, it } from "vitest";
import { ownersFor, parseCodeowners } from "../src/owners.ts";
import { EMPTY_POLICY, mergePolicies, type Policy } from "../src/policy/index.ts";

const CODEOWNERS = `
# Default owners
*                 @acme/everyone
*.ts              @ts-team
/docs/            @docs-team docs@acme.example
apps/api/         @api-team
src/**/auth.ts    @security
/build/logs/*     @ops
# no owners: nobody owns this path
/vendor/
`;

describe("CODEOWNERS", () => {
  const rules = parseCodeowners(CODEOWNERS);
  it("parses patterns and owners, skipping comments and blank lines", () => {
    expect(rules.map((r) => r.pattern)).toEqual([
      "*",
      "*.ts",
      "/docs/",
      "apps/api/",
      "src/**/auth.ts",
      "/build/logs/*",
      "/vendor/",
    ]);
    expect(rules[2]!.owners).toEqual(["@docs-team", "docs@acme.example"]);
  });

  it("gives each path the owners of the last pattern that matches, as GitHub does", () => {
    expect(ownersFor(rules, "README.md")).toEqual(["@acme/everyone"]);
    expect(ownersFor(rules, "lib/deep/util.ts")).toEqual(["@ts-team"]);
    expect(ownersFor(rules, "docs/guide/intro.md")).toEqual(["@docs-team", "docs@acme.example"]);
    // `/docs/` is anchored: a docs folder elsewhere isn't it.
    expect(ownersFor(rules, "lib/docs/a.md")).toEqual(["@acme/everyone"]);
    // `apps/api/` has a slash inside, so it is relative to the root.
    expect(ownersFor(rules, "apps/api/src/server.js")).toEqual(["@api-team"]);
    expect(ownersFor(rules, "src/core/auth.ts")).toEqual(["@security"]);
    expect(ownersFor(rules, "build/logs/today.log")).toEqual(["@ops"]);
    expect(ownersFor(rules, "build/logs/old/today.log")).toEqual(["@acme/everyone"]);
    expect(ownersFor(rules, "vendor/lib/x.js")).toEqual([]);
    expect(ownersFor([], "a.ts")).toEqual([]);
  });
});

describe("mergePolicies", () => {
  const repo: Policy = {
    version: 1,
    rules: [
      { id: "no-secrets", match: { paths: ["**/.env"] }, effect: "warn" },
      { id: "repo-only", match: { paths: ["db/**"] }, require: { claim: "exclusive" } },
    ],
    owners: { from: "CODEOWNERS" },
  };
  const org: Policy = {
    version: 1,
    rules: [
      { id: "no-secrets", match: { paths: ["**/.env*"] }, effect: "deny", message: "Org: no secrets." },
    ],
  };

  it("puts the organization's rules first and lets them win over a repository rule with the same id", () => {
    const merged = mergePolicies(org, repo);
    expect(merged.rules.map((r) => [r.id, r.effect ?? null])).toEqual([
      ["no-secrets", "deny"],
      ["repo-only", null],
    ]);
    // The repository's owners setting stays (an org policy has no CODEOWNERS of its own).
    expect(merged.owners).toEqual({ from: "CODEOWNERS" });
  });

  it("is the repository's policy when there is no org policy, and the org's when the repository has none", () => {
    expect(mergePolicies(null, repo)).toBe(repo);
    expect(mergePolicies(org, EMPTY_POLICY).rules).toEqual(org.rules);
  });
});
