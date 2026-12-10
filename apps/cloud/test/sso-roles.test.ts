// Roles from the identity provider's groups (ADR 0039): which groups a sign-in carries, and what role they decide.
// Pure: the routes and the sign-in are covered in sso.test.ts.
import { describe, expect, it } from "vitest";
import { groupsFrom, RoleConfigSchema, roleFromGroups } from "../src/sso-roles.ts";

const config = (over: Partial<Parameters<typeof RoleConfigSchema.parse>[0]> = {}) =>
  RoleConfigSchema.parse({
    mappings: [
      { group: "eng-leads", role: "admin" },
      { group: "eng", role: "member" },
    ],
    ...over,
  });

describe("groupsFrom", () => {
  it("reads a list of strings from the configured claim", () => {
    expect(groupsFrom({ groups: ["eng", "eng-leads"] }, "groups")).toEqual(["eng", "eng-leads"]);
    expect(groupsFrom({ roles: ["a"] }, "roles")).toEqual(["a"]);
    // Some IdPs send one group as a plain string.
    expect(groupsFrom({ groups: "eng" }, "groups")).toEqual(["eng"]);
    expect(groupsFrom({ groups: [] }, "groups")).toEqual([]);
  });

  it("says the groups are unknown when the claim is missing, malformed, or Entra's overage marker", () => {
    expect(groupsFrom({}, "groups")).toBeUndefined();
    expect(groupsFrom({ groups: [1, 2] }, "groups")).toBeUndefined();
    expect(groupsFrom({ groups: { a: 1 } }, "groups")).toBeUndefined();
    expect(groupsFrom(null, "groups")).toBeUndefined();
    // More than 200 groups: Entra drops the list and points at Graph instead.
    expect(
      groupsFrom({ _claim_names: { groups: "src1" }, _claim_sources: { src1: { endpoint: "x" } } }, "groups"),
    ).toBeUndefined();
    expect(groupsFrom({ groups: ["a"], _claim_names: { groups: "src1" } }, "groups")).toBeUndefined();
  });

  it("keeps the list bounded", () => {
    const many = Array.from({ length: 5000 }, (_, i) => `g${i}`);
    expect(groupsFrom({ groups: many }, "groups")).toHaveLength(1000);
    expect(groupsFrom({ groups: ["x".repeat(300), "ok"] }, "groups")).toEqual(["ok"]);
  });
});

describe("roleFromGroups", () => {
  it("lets the most privileged matching group win", () => {
    expect(roleFromGroups(config(), ["eng", "eng-leads"], "member")).toEqual({
      role: "admin",
      group: "eng-leads",
    });
    expect(roleFromGroups(config(), ["eng"], "member")).toBeNull();
  });

  it("never changes an owner, and changes nothing when the groups are unknown", () => {
    expect(roleFromGroups(config(), ["eng-leads"], "owner")).toBeNull();
    expect(roleFromGroups(config({ authoritative: true }), [], "owner")).toBeNull();
    expect(roleFromGroups(config({ authoritative: true }), undefined, "admin")).toBeNull();
  });

  it("only promotes unless the groups are authoritative", () => {
    // An admin made by hand stays one when no mapped group says otherwise.
    expect(roleFromGroups(config(), ["eng"], "admin")).toBeNull();
    expect(roleFromGroups(config(), [], "admin")).toBeNull();
    // Authoritative: the directory decides both ways, and no match means member.
    expect(roleFromGroups(config({ authoritative: true }), ["eng"], "admin")).toEqual({
      role: "member",
      group: "eng",
    });
    expect(roleFromGroups(config({ authoritative: true }), ["sales"], "admin")).toEqual({ role: "member" });
    expect(roleFromGroups(config({ authoritative: true }), ["eng-leads"], "member")).toEqual({
      role: "admin",
      group: "eng-leads",
    });
    expect(roleFromGroups(config({ authoritative: true }), ["eng-leads"], "admin")).toBeNull();
  });

  it("compares groups exactly (Entra object ids and Okta names alike)", () => {
    const entra = config({ mappings: [{ group: "6f8a1c3e-0b2d-4e5f-9a7b-1c2d3e4f5a6b", role: "admin" }] });
    expect(roleFromGroups(entra, ["6F8A1C3E-0B2D-4E5F-9A7B-1C2D3E4F5A6B"], "member")).toBeNull();
    expect(roleFromGroups(entra, ["6f8a1c3e-0b2d-4e5f-9a7b-1c2d3e4f5a6b"], "member")).toMatchObject({
      role: "admin",
    });
  });
});

describe("RoleConfigSchema", () => {
  it("defaults the claim, refuses owner and duplicate groups, and caps the mappings", () => {
    expect(config().claim).toBe("groups");
    expect(config().authoritative).toBe(false);
    expect(RoleConfigSchema.safeParse({ mappings: [{ group: "x", role: "owner" }] }).success).toBe(false);
    expect(
      RoleConfigSchema.safeParse({
        mappings: [
          { group: "x", role: "admin" },
          { group: "x", role: "member" },
        ],
      }).success,
    ).toBe(false);
    const many = Array.from({ length: 101 }, (_, i) => ({ group: `g${i}`, role: "member" as const }));
    expect(RoleConfigSchema.safeParse({ mappings: many }).success).toBe(false);
    expect(RoleConfigSchema.safeParse({ mappings: [] }).success).toBe(false);
  });
});
