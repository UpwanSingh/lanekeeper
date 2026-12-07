// SCIM 2.0 directory sync (PLAN.md §26; ADR 0018) through the Worker, with the requests Okta and Entra ID send:
// lookups by filter, creation, Okta's path-less deactivation, Entra's `Replace`/"False", PUT, DELETE, and what a
// provisioned or deprovisioned person can then reach.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Cloud, type Session, startCloud } from "./harness.ts";

let cloud: Cloud;
let owner: Session;
let token: string;
const base = () => `${cloud.url}/v1/scim/v2`;
const scim = (method: string, path: string, body?: unknown, auth = token) =>
  fetch(`${base()}${path}`, {
    method,
    headers: { Authorization: `Bearer ${auth}`, "Content-Type": "application/scim+json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

const oktaUser = (userName: string) => ({
  schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
  userName,
  name: { givenName: "Test", familyName: "User" },
  emails: [{ primary: true, value: userName, type: "work" }],
  displayName: "Test User",
  locale: "en-US",
  externalId: `00u${userName.length}`,
  groups: [],
  password: "1mz050nq",
  active: true,
});

type Member = { members: { login: string; role: string }[] };
const memberLogins = async () =>
  ((await (await owner.call("GET", "/v1/orgs/acme/members")).json()) as Member).members
    .map((m) => m.login)
    .sort();

beforeAll(async () => {
  cloud = await startCloud();
  owner = await cloud.signIn(9301, "oz");
  await owner.call("POST", "/v1/orgs", { slug: "acme", name: "Acme" });
  await cloud.setPlan("acme", "enterprise"); // its Enterprise features are what this tests
}, 120_000);
afterAll(() => cloud?.close());

describe("SCIM", () => {
  it("is off until an owner or admin creates a token, which works once shown and can be replaced", async () => {
    expect(await (await owner.call("GET", "/v1/orgs/acme/scim")).json()).toMatchObject({
      enabled: false,
      baseUrl: "http://localhost:8787/v1/scim/v2",
    });
    expect((await scim("GET", "/Users", undefined, "lk_scim_nope")).status).toBe(401);
    const first = ((await (await owner.call("POST", "/v1/orgs/acme/scim/token")).json()) as { token: string })
      .token;
    expect(first).toMatch(/^lk_scim_[0-9A-Za-z]{40}$/);
    token = ((await (await owner.call("POST", "/v1/orgs/acme/scim/token")).json()) as { token: string })
      .token;
    expect((await scim("GET", "/Users", undefined, first)).status).toBe(401);
    const res = await scim("GET", "/Users?startIndex=1&count=2");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/application\/scim\+json/);
    expect(await res.json()).toEqual({
      schemas: ["urn:ietf:params:scim:api:messages:2.0:ListResponse"],
      totalResults: 0,
      startIndex: 1,
      itemsPerPage: 0,
      Resources: [],
    });
  });

  it("provisions a person Okta's way: look up by userName, create, and they're a member", async () => {
    const lookup = await scim(
      "GET",
      `/Users?filter=${encodeURIComponent('userName eq "dana@acme.example"')}&startIndex=1&count=100`,
    );
    expect(((await lookup.json()) as { totalResults: number }).totalResults).toBe(0);
    const created = await scim("POST", "/Users", oktaUser("Dana@Acme.example"));
    expect(created.status).toBe(201);
    const dana = (await created.json()) as {
      id: string;
      active: boolean;
      userName: string;
      meta: { location: string };
    };
    expect(dana).toMatchObject({ active: true, userName: "Dana@Acme.example" });
    expect(dana.meta.location).toBe(`http://localhost:8787/v1/scim/v2/Users/${dana.id}`);
    expect(await memberLogins()).toEqual(["dana@acme.example", "oz"]);
    // The placeholder password Okta sends is never kept, nor returned.
    const env = await cloud.env();
    const stored = (await (env.DB as unknown as { prepare(q: string): { first(): Promise<{ j: string }> } })
      .prepare("SELECT group_concat(resource_json) AS j FROM scim_users")
      .first()) as { j: string };
    expect(stored.j).not.toContain("1mz050nq");
    expect(JSON.stringify(dana)).not.toContain("password");
    // Lookups are case-insensitive on userName and also work by externalId; a second create is a 409.
    const found = (await (
      await scim("GET", `/Users?filter=${encodeURIComponent('USERNAME EQ "dana@ACME.example"')}`)
    ).json()) as { Resources: { id: string }[] };
    expect(found.Resources.map((r) => r.id)).toEqual([dana.id]);
    const byExternal = (await (
      await scim("GET", `/Users?filter=${encodeURIComponent("externalId eq 00u17")}`)
    ).json()) as {
      totalResults: number;
    };
    expect(byExternal.totalResults).toBe(1);
    const again = await scim("POST", "/Users", oktaUser("dana@acme.example"));
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ status: "409", scimType: "uniqueness" });
    expect((await scim("GET", `/Users?filter=${encodeURIComponent('displayName co "x"')}`)).status).toBe(400);
  });

  it("deprovisions with Okta's path-less replace and reactivates with PUT", async () => {
    const { Resources } = (await (
      await scim("GET", `/Users?filter=${encodeURIComponent('userName eq "dana@acme.example"')}`)
    ).json()) as { Resources: { id: string }[] };
    const id = Resources[0]!.id;
    const off = await scim("PATCH", `/Users/${id}`, {
      schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
      Operations: [{ op: "replace", value: { active: false } }],
    });
    expect(off.status).toBe(200);
    expect(((await off.json()) as { active: boolean }).active).toBe(false);
    expect(await memberLogins()).toEqual(["oz"]);
    // Deactivated people are still returned to the IdP.
    expect(((await (await scim("GET", `/Users/${id}`)).json()) as { active: boolean }).active).toBe(false);
    const on = await scim("PUT", `/Users/${id}`, { ...oktaUser("dana@acme.example"), id, active: true });
    expect(on.status).toBe(200);
    expect(await memberLogins()).toEqual(["dana@acme.example", "oz"]);
  });

  it('takes Entra\'s shapes: capitalised ops, path active with "False", attribute paths, and DELETE', async () => {
    const created = (await (await scim("POST", "/Users", oktaUser("eve@acme.example"))).json()) as {
      id: string;
    };
    const patch = (ops: unknown[]) =>
      scim("PATCH", `/Users/${created.id}`, {
        schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
        Operations: ops,
      });
    const renamed = await patch([
      { op: "Replace", path: "name.familyName", value: "Smith" },
      { op: "Add", path: "displayName", value: "Eve Smith" },
    ]);
    expect(await renamed.json()).toMatchObject({ name: { familyName: "Smith" }, displayName: "Eve Smith" });
    expect((await patch([{ op: "Replace", path: "active", value: "False" }])).status).toBe(200);
    expect(await memberLogins()).toEqual(["dana@acme.example", "oz"]);
    expect((await patch([{ op: "Copy", path: "active" }])).status).toBe(400);
    expect((await scim("DELETE", `/Users/${created.id}`)).status).toBe(204);
    expect((await scim("GET", `/Users/${created.id}`)).status).toBe(404);
    expect(await (await scim("GET", "/Users/nope")).json()).toMatchObject({
      schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"],
      status: "404",
    });
  });

  it("pages through users, answers the probes IdPs make, and audits what it did", async () => {
    for (const n of ["f", "g", "h"]) await scim("POST", "/Users", oktaUser(`${n}@acme.example`));
    const page = (await (await scim("GET", "/Users?startIndex=2&count=2")).json()) as {
      totalResults: number;
      startIndex: number;
      itemsPerPage: number;
      Resources: { userName: string }[];
    };
    expect(page).toMatchObject({ totalResults: 4, startIndex: 2, itemsPerPage: 2 });
    expect(page.Resources.map((r) => r.userName)).toEqual(["f@acme.example", "g@acme.example"]);
    expect(
      ((await (await scim("GET", "/Groups?startIndex=1&count=100")).json()) as { totalResults: number })
        .totalResults,
    ).toBe(0);
    expect(
      ((await (await scim("GET", "/ServiceProviderConfig")).json()) as { patch: { supported: boolean } })
        .patch.supported,
    ).toBe(true);
    const types = (
      (await (await owner.call("GET", "/v1/orgs/acme/audit?limit=100")).json()) as {
        events: { type: string }[];
      }
    ).events.map((e) => e.type);
    expect(types).toEqual(
      expect.arrayContaining([
        "scim.enable",
        "scim.provision",
        "scim.deactivate",
        "scim.activate",
        "scim.delete",
      ]),
    );
    // Turning SCIM off makes the token stop working.
    expect((await owner.call("DELETE", "/v1/orgs/acme/scim")).status).toBe(200);
    expect((await scim("GET", "/Users")).status).toBe(401);
  });
});
