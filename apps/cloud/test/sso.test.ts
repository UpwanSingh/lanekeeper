// The M13 SSO gate: OpenID Connect sign-in through the real Worker against a mock identity provider that serves
// discovery, JWKS and a token endpoint (client_secret_basic + PKCE S256), signing ID tokens with real RSA and EC
// keys. Forged or mismatched tokens are refused, sign-ins start only from the dashboard, only allowed email domains
// get in, identities never merge with existing accounts by email, and enforced SSO keeps non-SSO browser sessions
// and the tokens they mint out (owners exempt).
import { createHash, generateKeyPairSync, type KeyObject, randomUUID, sign } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Cloud, type Session, startCloud } from "./harness.ts";
import { type MockServer, mockServer } from "./mock-server.ts";

const APP = "http://localhost:4321";
const CLIENT_ID = "lk-client";
const CLIENT_SECRET = "s3cret-value";
const CALLBACK = "http://localhost:8787/v1/auth/sso/callback";

interface Grant {
  nonce: string;
  challenge: string;
  redirectUri: string;
  sub: string;
  email?: string;
  /** Claim overrides (aud, iss, exp, …), applied after the defaults; `undefined` removes a claim. */
  claims?: Record<string, unknown>;
  key?: "rsa" | "ec" | "rogue" | "none";
  /** Header `kid`; null leaves it out. */
  kid?: string | null;
  /** Replaces the signature part. */
  signature?: string;
}

let cloud: Cloud;
let idp: MockServer;
/** A DNS-over-HTTPS resolver (Cloudflare's JSON shape) serving `txt`: name → TXT strings. */
let dns: MockServer;
const txt = new Map<string, string[]>();
let owner: Session;
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
const rogue = generateKeyPairSync("rsa", { modulusLength: 2048 });
const grants = new Map<string, Grant>();
let ip = 0;
/** Whether the IdP's discovery document lists the `groups` scope, as Okta's does (ADR 0039). */
let groupsScope = false;

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const errorOf = async (r: Response) =>
  ((await r.json()) as { error: { code: string; message: string } }).error;

function idToken(g: Grant): string {
  const now = Math.floor(Date.now() / 1000);
  const alg = g.key === "none" ? "none" : g.key === "ec" ? "ES256" : "RS256";
  const kid = g.kid === undefined ? (g.key === "ec" ? "e1" : "k1") : g.kid;
  const header = { alg, ...(kid === null || alg === "none" ? {} : { kid }), typ: "JWT" };
  // A JSON round trip drops claims overridden with `undefined`.
  const payload = JSON.parse(
    JSON.stringify({
      iss: idp.url,
      sub: g.sub,
      aud: CLIENT_ID,
      exp: now + 300,
      iat: now,
      nonce: g.nonce,
      ...(g.email ? { email: g.email, email_verified: true } : {}),
      ...g.claims,
    }),
  ) as object;
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  if (g.signature !== undefined) return `${input}.${g.signature}`;
  if (g.key === "none") return `${input}.`;
  if (g.key === "ec")
    return `${input}.${b64url(sign("sha256", Buffer.from(input), { key: ec.privateKey, dsaEncoding: "ieee-p1363" }))}`;
  const key: KeyObject = g.key === "rogue" ? rogue.privateKey : rsa.privateKey;
  return `${input}.${b64url(sign("sha256", Buffer.from(input), key))}`;
}

beforeAll(async () => {
  idp = await mockServer((r) => {
    if (r.path === "/.well-known/openid-configuration")
      return {
        body: {
          issuer: idp.url,
          authorization_endpoint: `${idp.url}/authorize`,
          token_endpoint: `${idp.url}/token`,
          jwks_uri: `${idp.url}/jwks`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256", "ES256"],
          ...(groupsScope ? { scopes_supported: ["openid", "email", "profile", "groups"] } : {}),
        },
      };
    if (r.path === "/jwks")
      return {
        body: {
          keys: [
            { ...rsa.publicKey.export({ format: "jwk" }), kid: "k1", use: "sig", alg: "RS256" },
            { ...ec.publicKey.export({ format: "jwk" }), kid: "e1", use: "sig", alg: "ES256" },
          ],
        },
      };
    if (r.path === "/token" && r.method === "POST") {
      const form = new URLSearchParams(r.body);
      const g = grants.get(form.get("code") ?? "");
      grants.delete(form.get("code") ?? "");
      const basic = `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64")}`;
      const verifier = form.get("code_verifier") ?? "";
      if (
        !g ||
        r.headers.authorization !== basic ||
        form.get("grant_type") !== "authorization_code" ||
        form.get("redirect_uri") !== g.redirectUri ||
        b64url(createHash("sha256").update(verifier).digest()) !== g.challenge
      )
        return { status: 400, body: { error: "invalid_grant" } };
      return { body: { access_token: "at", token_type: "Bearer", id_token: idToken(g) } };
    }
    return { status: 404, body: {} };
  });
  dns = await mockServer((r) => {
    const q = new URL(r.path, "http://dns").searchParams;
    const name = q.get("name") ?? "";
    const records = txt.get(name);
    return {
      body: records
        ? { Status: 0, Answer: records.map((v) => ({ name: `${name}.`, type: 16, TTL: 60, data: `"${v}"` })) }
        : { Status: 3 },
    };
  });
  cloud = await startCloud({
    SECRETS_KEY: "test-secrets-key-0123456789abcdefghij",
    DNS_RESOLVER_URL: `${dns.url}/dns-query`,
  });
  owner = await cloud.signIn(9001, "olive");
  await owner.call("POST", "/v1/orgs", { slug: "acme", name: "Acme" });
  await cloud.setPlan("acme", "enterprise"); // its Enterprise features are what this tests
  const configured = await owner.call("PUT", "/v1/orgs/acme/sso", connection(["acme.example"]));
  expect(configured.status).toBe(200);
}, 120_000);
afterAll(async () => {
  await cloud?.close();
  await idp?.close();
  await dns?.close();
});

function connection(allowedDomains: string[], enforced = false) {
  return { issuer: idp.url, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, allowedDomains, enforced };
}

/** A fresh client address per request, so the per-IP limiter stays out of the way. */
const fromNewClient = () => ({ "cf-connecting-ip": `10.1.${Math.floor(++ip / 250)}.${ip % 250}` });

/** The dashboard's sign-in form: a POST with the dashboard's Origin. */
function startSso(org: string, headers: Record<string, string> = { Origin: APP }) {
  return fetch(`${cloud.url}/v1/auth/sso/start`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...fromNewClient(), ...headers },
    body: new URLSearchParams({ org }),
  });
}

/** A browser session from a session cookie, with its CSRF token. */
async function asSession(cookie: string) {
  const me = (await (await fetch(`${cloud.url}/v1/me`, { headers: { Cookie: cookie } })).json()) as {
    user: { id: string; login: string };
    orgs: { slug: string; role: string }[];
    csrf: string;
  };
  const call = (method: string, path: string, body?: unknown) =>
    fetch(`${cloud.url}${path}`, {
      method,
      headers: {
        Cookie: cookie,
        "X-CSRF-Token": me.csrf,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { me, call };
}

/** Plays the browser and the IdP: start → (user signs in at the IdP) → callback. */
async function ssoSignIn(user: Omit<Grant, "nonce" | "challenge" | "redirectUri">, org = "acme") {
  const start = await startSso(org);
  expect(start.status).toBe(302);
  const authorize = new URL(start.headers.get("location") ?? "");
  const cookie =
    start.headers
      .getSetCookie()
      .find((c) => c.startsWith("lk_sso="))
      ?.split(";")[0] ?? "";
  const q = authorize.searchParams;
  const code = randomUUID();
  grants.set(code, {
    nonce: q.get("nonce") ?? "",
    challenge: q.get("code_challenge") ?? "",
    redirectUri: q.get("redirect_uri") ?? "",
    ...user,
  });
  const callback = await fetch(`${cloud.url}/v1/auth/sso/callback?code=${code}&state=${q.get("state")}`, {
    redirect: "manual",
    headers: { ...fromNewClient(), Cookie: cookie },
  });
  const sessionCookie =
    callback.headers
      .getSetCookie()
      .find((c) => c.startsWith("lk_session="))
      ?.split(";")[0] ?? null;
  return { authorize, callback, sessionCookie, stateCookie: cookie };
}

/** Signs in through SSO and returns the browser session. */
async function ssoSession(user: Omit<Grant, "nonce" | "challenge" | "redirectUri">, org = "acme") {
  const r = await ssoSignIn(user, org);
  expect(r.callback.status, await r.callback.clone().text()).toBe(302);
  return asSession(r.sessionCookie ?? "");
}

describe("SSO (OpenID Connect)", () => {
  it("signs a new member in through the IdP with PKCE and a verified ID token, and recognises them next time", async () => {
    const first = await ssoSignIn({ sub: "u-100", email: "Dana@Acme.example" });
    const q = first.authorize.searchParams;
    expect(first.authorize.origin + first.authorize.pathname).toBe(`${idp.url}/authorize`);
    expect(q.get("response_type")).toBe("code");
    expect(q.get("scope")).toBe("openid email profile");
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("client_id")).toBe(CLIENT_ID);
    // The same redirect URI the settings page tells admins to register.
    expect(q.get("redirect_uri")).toBe(CALLBACK);
    expect(first.callback.status).toBe(302);
    expect(first.callback.headers.get("location")).toBe(`${APP}/acme`);
    const { me } = await asSession(first.sessionCookie ?? "");
    expect(me.user.login).toBe("dana@acme.example");
    expect(me.orgs).toEqual([expect.objectContaining({ slug: "acme", role: "member" })]);
    // The same subject next time is the same user.
    const again = await ssoSession({ sub: "u-100", email: "dana@acme.example" });
    expect(again.me.user.id).toBe(me.user.id);

    // A sign-in's state works once: replaying its cookie and state with another code is refused.
    const replayCookie = first.stateCookie;
    const code = randomUUID();
    grants.set(code, {
      nonce: q.get("nonce") ?? "",
      challenge: q.get("code_challenge") ?? "",
      redirectUri: q.get("redirect_uri") ?? "",
      sub: "u-100",
      email: "dana@acme.example",
    });
    const replay = await fetch(`${cloud.url}/v1/auth/sso/callback?code=${code}&state=${q.get("state")}`, {
      redirect: "manual",
      headers: { ...fromNewClient(), Cookie: replayCookie },
    });
    expect(replay.status).toBe(400);
    expect((await errorOf(replay)).code).toBe("bad_state");
  });

  it("accepts ES256 ID tokens too", async () => {
    const { me } = await ssoSession({ sub: "u-ec", email: "eve@acme.example", key: "ec" });
    expect(me.user.login).toBe("eve@acme.example");
  });

  it("refuses ID tokens that fail validation, each for its own reason, without starting a session", async () => {
    const now = Math.floor(Date.now() / 1000);
    const cases: [string, Partial<Grant>, RegExp][] = [
      ["signed by another key", { key: "rogue" }, /signature doesn't verify/],
      ["unsigned (alg none)", { key: "none" }, /signed with none aren't accepted/],
      ["with an unknown key id", { kid: "nope" }, /No signing key/],
      ["with a signature that isn't base64url", { signature: "a" }, /isn't base64url/],
      ["for another client", { claims: { aud: "someone-else" } }, /isn't meant for this application/],
      ["several audiences without azp", { claims: { aud: [CLIENT_ID, "other"] } }, /authorized party/],
      ["authorized for another party", { claims: { azp: "other" } }, /authorized party/],
      ["from another issuer", { claims: { iss: "https://evil.example" } }, /different issuer/],
      ["expired", { claims: { exp: now - 3600 } }, /expired/],
      ["issued in the future", { claims: { iat: now + 3600 } }, /in the future/],
      ["with a different nonce", { claims: { nonce: "replayed" } }, /doesn't match this sign-in attempt/],
      ["without a nonce", { claims: { nonce: undefined } }, /doesn't match this sign-in attempt/],
    ];
    for (const [what, grant, message] of cases) {
      const r = await ssoSignIn({ sub: `bad-${what}`, email: "x@acme.example", ...grant });
      expect(r.callback.status, what).toBe(400);
      const err = await errorOf(r.callback);
      expect(err.code, what).toBe("sso_failed");
      expect(err.message, what).toMatch(message);
      expect(r.sessionCookie, what).toBeNull();
    }
  });

  it("starts only from the dashboard, and refuses callbacks that don't belong to this browser's sign-in", async () => {
    // Another site can't start a sign-in in a visitor's browser (login CSRF through an attacker's own org and IdP).
    expect((await fetch(`${cloud.url}/v1/auth/sso/start?org=acme`)).status).toBe(404);
    expect((await startSso("acme", {})).status).toBe(403);
    expect((await startSso("acme", { Origin: "https://evil.example" })).status).toBe(403);
    // A state that isn't this browser's, or no SSO cookie at all.
    const start = await startSso("acme");
    const cookie =
      start.headers
        .getSetCookie()
        .find((c) => c.startsWith("lk_sso="))
        ?.split(";")[0] ?? "";
    const mismatched = await fetch(`${cloud.url}/v1/auth/sso/callback?code=x&state=not-the-state`, {
      headers: { ...fromNewClient(), Cookie: cookie },
    });
    expect(mismatched.status).toBe(400);
    expect((await errorOf(mismatched)).code).toBe("bad_state");
    expect(
      (await fetch(`${cloud.url}/v1/auth/sso/callback?code=x&state=y`, { headers: fromNewClient() })).status,
    ).toBe(400);
    const denied = await fetch(
      `${cloud.url}/v1/auth/sso/callback?error=access_denied&error_description=No+access`,
      {
        headers: fromNewClient(),
      },
    );
    expect((await errorOf(denied)).message).toMatch(/No access/);
  });

  it("admits only verified emails in the org's allowed domains, even if the IdP lets anyone sign up", async () => {
    const outsider = await ssoSignIn({ sub: "u-gmail", email: "someone@gmail.example" });
    expect(outsider.callback.status).toBe(403);
    expect((await errorOf(outsider.callback)).code).toBe("sso_domain");
    expect(outsider.sessionCookie).toBeNull();
    const unverified = await ssoSignIn({
      sub: "u-unverified",
      email: "ceo@acme.example",
      claims: { email_verified: false },
    });
    expect(unverified.callback.status).toBe(403);
    expect(unverified.sessionCookie).toBeNull();
    const noEmail = await ssoSignIn({ sub: "u-no-email" });
    expect(noEmail.callback.status).toBe(403);
  });

  it("never merges an SSO identity into an existing account by email", async () => {
    const env = (await cloud.env()) as unknown as {
      DB: { prepare(sql: string): { bind(...v: unknown[]): { run(): Promise<unknown> } } };
    };
    await env.DB.prepare("UPDATE users SET email = ? WHERE id = ?")
      .bind("olive@acme.example", owner.userId)
      .run();
    const { me } = await ssoSession({ sub: "u-olive-lookalike", email: "olive@acme.example" });
    expect(me.user.id).not.toBe(owner.userId);
    expect(me.orgs).toEqual([expect.objectContaining({ slug: "acme", role: "member" })]);
  });

  it("validates the connection when it is saved, lets the dashboard save it, and only owners and admins may change it", async () => {
    const other = await mockServer(() => ({
      body: {
        issuer: "https://elsewhere.example",
        authorization_endpoint: "https://a",
        token_endpoint: "https://t",
        jwks_uri: "https://j",
      },
    }));
    try {
      const wrongIssuer = await owner.call("PUT", "/v1/orgs/acme/sso", {
        ...connection(["acme.example"]),
        issuer: other.url,
      });
      expect(wrongIssuer.status).toBe(400);
      expect((await errorOf(wrongIssuer)).message).toMatch(/different issuer/);
    } finally {
      await other.close();
    }
    const plainHttp = await owner.call("PUT", "/v1/orgs/acme/sso", {
      ...connection(["acme.example"]),
      issuer: "http://idp.example.com",
    });
    expect(plainHttp.status).toBe(400);
    expect((await errorOf(plainHttp)).message).toMatch(/https/);
    expect((await owner.call("PUT", "/v1/orgs/acme/sso", connection(["not a domain"]))).status).toBe(400);
    // The status never includes the secret.
    const status = (await (await owner.call("GET", "/v1/orgs/acme/sso")).json()) as Record<string, unknown>;
    expect(status).toEqual({
      available: true,
      configured: true,
      redirectUri: CALLBACK,
      kind: "oidc",
      issuer: idp.url,
      clientId: CLIENT_ID,
      allowedDomains: ["acme.example"],
      enforced: false,
    });
    // The dashboard saves with PUT from its own origin: the CORS preflight must allow it.
    const preflight = await fetch(`${cloud.url}/v1/orgs/acme/sso`, {
      method: "OPTIONS",
      headers: { Origin: APP, "Access-Control-Request-Method": "PUT" },
    });
    expect(preflight.headers.get("access-control-allow-methods")).toMatch(/\bPUT\b/);
    // A member's request with a valid CSRF token is refused on the role, not on CSRF.
    const member = await ssoSession({ sub: "u-200", email: "max@acme.example" });
    const forbidden = await member.call("DELETE", "/v1/orgs/acme/sso");
    expect(forbidden.status).toBe(403);
    expect((await errorOf(forbidden)).code).toBe("forbidden");
  });

  it("enforced SSO keeps non-SSO sessions, and the tokens and CLI sign-ins they mint, out; owners and SSO in", async () => {
    await owner.call("POST", "/v1/orgs", { slug: "beta", name: "Beta" });
    await cloud.setPlan("beta", "enterprise"); // its Enterprise features are what this tests
    expect((await owner.call("PUT", "/v1/orgs/beta/sso", connection(["beta.example"]))).status).toBe(200);
    // A GitHub-signed-in member, invited before enforcement, with a token minted then.
    const invite = (await (
      await owner.call("POST", "/v1/orgs/beta/invites", { githubLogin: "pat" })
    ).json()) as {
      url: string;
    };
    const pat = await cloud.signIn(9002, "pat");
    await pat.call("POST", "/v1/invites/accept", { token: invite.url.split("/invite/")[1] });
    const mint = async (s: { call: Session["call"] }) =>
      (
        (await (await s.call("POST", "/v1/tokens", { name: "t", scopes: ["read"] })).json()) as {
          token: string;
        }
      ).token;
    const withToken = (token: string) =>
      fetch(`${cloud.url}/v1/orgs/beta/repos`, { headers: { Authorization: `Bearer ${token}` } });
    const cli = async (approver: { call: Session["call"] }) => {
      const started = (await (
        await fetch(`${cloud.url}/v1/auth/device/start`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...fromNewClient() },
          body: JSON.stringify({ clientName: "lk" }),
        })
      ).json()) as { device_code: string; user_code: string };
      const approved = await approver.call("POST", "/v1/auth/device/approve", {
        userCode: started.user_code,
      });
      expect(approved.status).toBe(200);
      const polled = (await (
        await fetch(`${cloud.url}/v1/auth/device/poll`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...fromNewClient() },
          body: JSON.stringify({ deviceCode: started.device_code }),
        })
      ).json()) as { token: string };
      return polled.token;
    };
    const before = await mint(pat);
    expect((await pat.call("GET", "/v1/orgs/beta/repos")).status).toBe(200);
    expect((await withToken(before)).status).toBe(200);

    expect((await owner.call("PUT", "/v1/orgs/beta/sso", connection(["beta.example"], true))).status).toBe(
      200,
    );
    const blocked = await pat.call("GET", "/v1/orgs/beta/repos");
    expect(blocked.status).toBe(403);
    expect((await errorOf(blocked)).code).toBe("sso_required");
    // Tokens from a non-SSO session can't get around it: the old one, a new one, or a CLI sign-in it approves.
    expect((await withToken(before)).status).toBe(403);
    expect((await withToken(await mint(pat))).status).toBe(403);
    expect((await withToken(await cli(pat))).status).toBe(403);
    // Owners keep access (no lockout); SSO sessions, and the tokens and CLI sign-ins they mint, get in.
    expect((await owner.call("GET", "/v1/orgs/beta/repos")).status).toBe(200);
    const sso = await ssoSession({ sub: "u-300", email: "sam@beta.example" }, "beta");
    expect((await sso.call("GET", "/v1/orgs/beta/repos")).status).toBe(200);
    expect((await withToken(await mint(sso))).status).toBe(200);
    expect((await withToken(await cli(sso))).status).toBe(200);
  });

  it("signs a person the directory provisioned (SCIM) in as that user, and keeps a deprovisioned one out", async () => {
    const scimToken = (
      (await (await owner.call("POST", "/v1/orgs/acme/scim/token")).json()) as { token: string }
    ).token;
    const scimCall = (method: string, path: string, body: unknown) =>
      fetch(`${cloud.url}/v1/scim/v2${path}`, {
        method,
        headers: { Authorization: `Bearer ${scimToken}`, "Content-Type": "application/scim+json" },
        body: JSON.stringify(body),
      });
    const provisioned = (await (
      await scimCall("POST", "/Users", {
        userName: "Sam@Acme.example",
        name: { givenName: "Sam" },
        active: true,
      })
    ).json()) as { id: string };
    const membersBefore = (await (await owner.call("GET", "/v1/orgs/acme/members")).json()) as {
      members: { id: string; login: string }[];
    };
    const samId = membersBefore.members.find((m) => m.login === "sam@acme.example")!.id;
    // The first SSO sign-in reaches the provisioned user, not a new one.
    const first = await ssoSession({ sub: "u-sam", email: "sam@acme.example" });
    expect(first.me.user.id).toBe(samId);
    // Deprovisioned in the directory: no SSO sign-in, even though the IdP still signs them in.
    await scimCall("PATCH", `/Users/${provisioned.id}`, {
      schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
      Operations: [{ op: "replace", value: { active: false } }],
    });
    const after = await ssoSignIn({ sub: "u-sam", email: "sam@acme.example" });
    expect(after.callback.status).toBe(403);
    expect(await after.callback.text()).toMatch(/directory has deactivated/);
    await owner.call("DELETE", "/v1/orgs/acme/scim");
  });

  it("verifies a domain by its TXT record, one org per domain, and routes SSO sign-in by email", async () => {
    const added = (await (
      await owner.call("POST", "/v1/orgs/acme/domains", { domain: "Acme.example" })
    ).json()) as {
      domain: string;
      record: { name: string; type: string; value: string };
    };
    expect(added.domain).toBe("acme.example");
    expect(added.record).toMatchObject({ name: "_lanekeeper.acme.example", type: "TXT" });
    expect(added.record.value).toMatch(/^lanekeeper-verification=/);
    // Not published yet: refused with the record to add.
    const early = await owner.call("POST", "/v1/orgs/acme/domains/acme.example/verify");
    expect(early.status).toBe(400);
    expect(((await early.json()) as { error: { message: string } }).error.message).toContain(
      added.record.value,
    );
    // Starting SSO by email needs a verified domain.
    const startByEmail = (email: string) =>
      fetch(`${cloud.url}/v1/auth/sso/start`, {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: APP, ...fromNewClient() },
        body: new URLSearchParams({ email }),
      });
    expect((await startByEmail("kim@acme.example")).status).toBe(404);
    txt.set(added.record.name, ["some-other=record", added.record.value]);
    expect(await (await owner.call("POST", "/v1/orgs/acme/domains/acme.example/verify")).json()).toEqual({
      verified: true,
    });
    const started = await startByEmail("Kim@ACME.example");
    expect(started.status).toBe(302);
    expect(new URL(started.headers.get("location") ?? "").origin).toBe(idp.url);
    expect((await startByEmail("kim@elsewhere.example")).status).toBe(404);
    // Another org can add the domain but not verify it while acme holds it.
    const other = await cloud.signIn(9050, "otto");
    await other.call("POST", "/v1/orgs", { slug: "other", name: "Other" });
    await cloud.setPlan("other", "enterprise"); // its Enterprise features are what this tests
    const theirs = (await (
      await other.call("POST", "/v1/orgs/other/domains", { domain: "acme.example" })
    ).json()) as {
      record: { name: string; value: string };
    };
    txt.set(theirs.record.name, [added.record.value, theirs.record.value]);
    expect((await other.call("POST", "/v1/orgs/other/domains/acme.example/verify")).status).toBe(409);
    const list = (await (await owner.call("GET", "/v1/orgs/acme/domains")).json()) as {
      domains: { domain: string; verifiedAt: string | null }[];
    };
    expect(list.domains).toEqual([
      expect.objectContaining({ domain: "acme.example", verifiedAt: expect.any(String) }),
    ]);
    expect((await owner.call("DELETE", "/v1/orgs/acme/domains/acme.example")).status).toBe(200);
    expect((await startByEmail("kim@acme.example")).status).toBe(404);
  });

  it("keeps a removed member out even though the IdP still signs them in", async () => {
    const first = await ssoSession({ sub: "u-400", email: "rae@acme.example" });
    expect((await owner.call("DELETE", `/v1/orgs/acme/members/${first.me.user.id}`)).status).toBe(200);
    const again = await ssoSignIn({ sub: "u-400", email: "rae@acme.example" });
    expect(again.callback.status).toBe(403);
    expect(again.sessionCookie).toBeNull();
  });

  it("an SSO user can't accept an invite addressed to a GitHub login", async () => {
    const invite = (await (
      await owner.call("POST", "/v1/orgs/acme/invites", { githubLogin: "lee" })
    ).json()) as {
      url: string;
    };
    const lee = await ssoSession({ sub: "u-500", email: "lee@acme.example" });
    // A valid, CSRF-checked request: refused only because the SSO user's login (an email) isn't the GitHub login.
    const accepted = await lee.call("POST", "/v1/invites/accept", { token: invite.url.split("/invite/")[1] });
    expect(accepted.status).toBe(404);
  });
});

describe("roles from the IdP's groups (ADR 0039)", () => {
  const MAPPING = {
    mappings: [
      { group: "eng-leads", role: "admin" },
      { group: "eng", role: "member" },
    ],
  };
  type Events = { events: { actor: string; data: Record<string, unknown> }[] };
  const roleOf = async (user: Omit<Grant, "nonce" | "challenge" | "redirectUri">) =>
    (await ssoSession(user)).me.orgs.find((o) => o.slug === "acme")?.role;

  it("lets only owners set the mapping, on Enterprise, refuses owner as a role, and audits changes", async () => {
    expect((await owner.call("GET", "/v1/orgs/acme/sso/roles")).status).toBe(200);
    expect(await (await owner.call("GET", "/v1/orgs/acme/sso/roles")).json()).toEqual({ config: null });
    const bad = await owner.call("PUT", "/v1/orgs/acme/sso/roles", {
      mappings: [{ group: "x", role: "owner" }],
    });
    expect(bad.status).toBe(400);
    await cloud.setPlan("acme", "team");
    const gated = await owner.call("PUT", "/v1/orgs/acme/sso/roles", MAPPING);
    expect(gated.status).toBe(403);
    expect((await errorOf(gated)).code).toBe("plan_required");
    await cloud.setPlan("acme", "enterprise");
    expect((await owner.call("PUT", "/v1/orgs/acme/sso/roles", MAPPING)).status).toBe(200);
    expect(await (await owner.call("GET", "/v1/orgs/acme/sso/roles")).json()).toEqual({
      config: { claim: "groups", authoritative: false, ...MAPPING },
    });
    // An admin who isn't an owner can't read or change it (they could demote the other admins).
    const ada = await ssoSession({
      sub: "u-roles-ada",
      email: "ada@acme.example",
      claims: { groups: ["eng-leads"] },
    });
    expect(ada.me.orgs.find((o) => o.slug === "acme")?.role).toBe("admin");
    expect((await ada.call("GET", "/v1/orgs/acme/sso/roles")).status).toBe(403);
    expect((await ada.call("DELETE", "/v1/orgs/acme/sso/roles")).status).toBe(403);
    const updates = (await (
      await owner.call("GET", "/v1/orgs/acme/audit?type=sso.roles_update")
    ).json()) as Events;
    expect(updates.events.at(-1)?.data).toMatchObject({ claim: "groups", authoritative: false });
  });

  it("asks Okta-style issuers for the groups scope once a mapping exists", async () => {
    groupsScope = true;
    try {
      const r = await ssoSignIn({ sub: "u-roles-scope", email: "sky@acme.example" });
      expect(r.authorize.searchParams.get("scope")).toBe("openid email profile groups");
    } finally {
      groupsScope = false;
    }
    const plain = await ssoSignIn({ sub: "u-roles-scope", email: "sky@acme.example" });
    expect(plain.authorize.searchParams.get("scope")).toBe("openid email profile");
  });

  it("promotes from a mapped group at sign-in, demotes only when the groups are authoritative, and audits why", async () => {
    const bo = { sub: "u-roles-bo", email: "bo@acme.example" };
    expect(await roleOf({ ...bo, claims: { groups: ["eng"] } })).toBe("member");
    expect(await roleOf({ ...bo, claims: { groups: ["eng", "eng-leads"] } })).toBe("admin");
    const audit = (await (await owner.call("GET", "/v1/orgs/acme/audit?type=member.role")).json()) as Events;
    expect(audit.events.at(-1)).toMatchObject({
      actor: "system",
      data: { from: "member", role: "admin", via: "sso_groups", group: "eng-leads" },
    });
    // Not authoritative: leaving the admin group doesn't demote (an admin made by hand stays one).
    expect(await roleOf({ ...bo, claims: { groups: ["eng"] } })).toBe("admin");
    await owner.call("PUT", "/v1/orgs/acme/sso/roles", { ...MAPPING, authoritative: true });
    expect(await roleOf({ ...bo, claims: { groups: ["eng"] } })).toBe("member");
    expect(await roleOf({ ...bo, claims: { groups: ["eng-leads"] } })).toBe("admin");
    // Groups the sign-in doesn't carry change nothing: no claim, or Entra's overage marker.
    expect(await roleOf(bo)).toBe("admin");
    expect(
      await roleOf({
        ...bo,
        claims: { _claim_names: { groups: "src1" }, _claim_sources: { src1: { endpoint: "x" } } },
      }),
    ).toBe("admin");
    // Authoritative, and in no mapped group: member.
    expect(await roleOf({ ...bo, claims: { groups: ["sales"] } })).toBe("member");
  });

  it("stops applying below Enterprise, keeping roles as they are, and can be removed on any plan", async () => {
    const cy = { sub: "u-roles-cy", email: "cy@acme.example" };
    expect(await roleOf({ ...cy, claims: { groups: ["eng"] } })).toBe("member");
    await cloud.setPlan("acme", "team");
    try {
      expect(await roleOf({ ...cy, claims: { groups: ["eng-leads"] } })).toBe("member");
      expect((await owner.call("DELETE", "/v1/orgs/acme/sso/roles")).status).toBe(200);
    } finally {
      await cloud.setPlan("acme", "enterprise");
    }
    expect(await (await owner.call("GET", "/v1/orgs/acme/sso/roles")).json()).toEqual({ config: null });
    expect(await roleOf({ ...cy, claims: { groups: ["eng-leads"] } })).toBe("member");
    const removed = (await (
      await owner.call("GET", "/v1/orgs/acme/audit?type=sso.roles_remove")
    ).json()) as Events;
    expect(removed.events).toHaveLength(1);
  });
});
