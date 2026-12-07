// SSO through WorkOS (SAML and other IdP protocols; PLAN.md §26; ADR 0018) against a mock WorkOS API: the
// authorize redirect with state and PKCE, redeeming the code with the org's API key, and the checks on the profile
// (its WorkOS organization, the allowed email domains).
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Cloud, type Session, startCloud } from "./harness.ts";
import { type MockServer, mockServer } from "./mock-server.ts";

const APP = "http://localhost:4321";
const ORG = "org_01HACME";
let cloud: Cloud;
let workos: MockServer;
let owner: Session;
let ip = 0;
/** What the mock's IdP "signs in" for each code, with the PKCE challenge it was issued under. */
const codes = new Map<string, { challenge: string; profile: Record<string, unknown> }>();

beforeAll(async () => {
  workos = await mockServer((r) => {
    if (r.path !== "/sso/token") return { status: 404, body: {} };
    const body = JSON.parse(r.body) as Record<string, string>;
    const grant = codes.get(body.code ?? "");
    const verifierOk =
      grant &&
      createHash("sha256")
        .update(body.code_verifier ?? "")
        .digest("base64url") === grant.challenge;
    if (!grant || body.client_id !== "client_01" || body.client_secret !== "sk_test_123" || !verifierOk)
      return { status: 400, body: { error: "invalid_grant" } };
    return { body: { token_type: "Bearer", access_token: "at", expires_in: 600, profile: grant.profile } };
  });
  cloud = await startCloud({
    SECRETS_KEY: "test-secrets-key-0123456789abcdefghij",
    WORKOS_API_URL: workos.url,
  });
  owner = await cloud.signIn(9401, "wren");
  await owner.call("POST", "/v1/orgs", { slug: "acme", name: "Acme" });
  await cloud.setPlan("acme", "enterprise"); // its Enterprise features are what this tests
}, 120_000);
afterAll(async () => {
  await cloud?.close();
  await workos?.close();
});

/** Plays the browser and WorkOS: start → (the person signs in at their IdP via WorkOS) → callback. */
async function signIn(profile: Record<string, unknown>) {
  const start = await fetch(`${cloud.url}/v1/auth/sso/start`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: APP,
      "cf-connecting-ip": `10.9.0.${++ip}`,
    },
    body: new URLSearchParams({ org: "acme" }),
  });
  const authorize = new URL(start.headers.get("location") ?? "");
  const cookie =
    start.headers
      .getSetCookie()
      .find((c) => c.startsWith("lk_sso="))
      ?.split(";")[0] ?? "";
  const code = randomUUID();
  codes.set(code, { challenge: authorize.searchParams.get("code_challenge") ?? "", profile });
  const callback = await fetch(
    `${cloud.url}/v1/auth/sso/callback?code=${code}&state=${authorize.searchParams.get("state")}`,
    { redirect: "manual", headers: { Cookie: cookie, "cf-connecting-ip": `10.9.1.${ip}` } },
  );
  return { authorize, callback };
}

const profile = (over: Record<string, unknown> = {}) => ({
  object: "profile",
  id: "prof_01",
  email: "kai@acme.example",
  first_name: "Kai",
  last_name: "Lee",
  organization_id: ORG,
  connection_id: "conn_01",
  connection_type: "OktaSAML",
  idp_id: "00u1",
  role: { slug: "member" },
  custom_attributes: {},
  raw_attributes: {},
  ...over,
});

describe("SSO through WorkOS", () => {
  it("saves a WorkOS connection without contacting an issuer, and needs the WorkOS organization", async () => {
    const base = {
      kind: "workos",
      clientId: "client_01",
      clientSecret: "sk_test_123",
      allowedDomains: ["acme.example"],
    };
    expect((await owner.call("PUT", "/v1/orgs/acme/sso", base)).status).toBe(400);
    expect((await owner.call("PUT", "/v1/orgs/acme/sso", { ...base, organization: "nope" })).status).toBe(
      400,
    );
    expect((await owner.call("PUT", "/v1/orgs/acme/sso", { ...base, organization: ORG })).status).toBe(200);
    expect(await (await owner.call("GET", "/v1/orgs/acme/sso")).json()).toMatchObject({
      configured: true,
      kind: "workos",
      organization: ORG,
      clientId: "client_01",
      allowedDomains: ["acme.example"],
    });
  });

  it("signs a person in: WorkOS's authorize URL with state and PKCE, then the profile from the code", async () => {
    const { authorize, callback } = await signIn(profile());
    expect(authorize.origin + authorize.pathname).toBe(`${workos.url}/sso/authorize`);
    expect(Object.fromEntries(authorize.searchParams)).toMatchObject({
      client_id: "client_01",
      response_type: "code",
      organization: ORG,
      redirect_uri: "http://localhost:8787/v1/auth/sso/callback",
      code_challenge_method: "S256",
    });
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe(`${APP}/acme`);
    const session = callback.headers
      .getSetCookie()
      .find((c) => c.startsWith("lk_session="))!
      .split(";")[0]!;
    const me = (await (await fetch(`${cloud.url}/v1/me`, { headers: { Cookie: session } })).json()) as {
      user: { login: string; name: string };
      orgs: { slug: string; role: string }[];
    };
    expect(me.user).toMatchObject({ login: "kai@acme.example", name: "Kai Lee" });
    expect(me.orgs).toEqual([expect.objectContaining({ slug: "acme", role: "member" })]);
  });

  it("refuses a profile from another WorkOS organization, or with an email outside the allowed domains", async () => {
    const elsewhere = await signIn(profile({ id: "prof_02", organization_id: "org_01HOTHER" }));
    expect(elsewhere.callback.status).toBe(400);
    expect(await elsewhere.callback.text()).toMatch(/different organization's connection/);
    const outsider = await signIn(profile({ id: "prof_03", email: "x@evil.example" }));
    expect(outsider.callback.status).toBe(403);
    expect(((await outsider.callback.json()) as { error: { code: string } }).error.code).toBe("sso_domain");
  });
});
