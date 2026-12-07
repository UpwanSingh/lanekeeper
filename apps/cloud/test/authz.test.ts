// Authorization regressions from the pre-launch security audit (ADR 0024), through the real Worker: admins can't
// take over owners (by repointing SSO, by removing them, or through SCIM and domains), a person the directory
// provisioned links only to the identity provider they were provisioned under, Slack installs need a browser
// session or unscoped admin token, GitHub-addressed invites only go to GitHub accounts, and invites can be withdrawn
// and lapse when their sender loses the right to invite.
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Cloud, type Session, startCloud } from "./harness.ts";
import { type MockServer, mockServer } from "./mock-server.ts";

const APP = "http://localhost:4321";
const CLIENT_ID = "lk-client";
const CLIENT_SECRET = "s3cret-value";

interface Idp {
  server: MockServer;
  url: string;
  grants: Map<string, { nonce: string; challenge: string; sub: string; email: string }>;
}

let cloud: Cloud;
let slack: MockServer;
let idpA: Idp;
let idpB: Idp;
let ip = 0;
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const newClient = () => ({ "cf-connecting-ip": `10.7.${Math.floor(++ip / 250)}.${ip % 250}` });
const errorOf = async (r: Response) => ((await r.json()) as { error: { code: string } }).error;

/** An OpenID provider (discovery, JWKS, token endpoint with PKCE) that signs in whoever a test says. */
async function startIdp(): Promise<Idp> {
  const grants: Idp["grants"] = new Map();
  const idp = { grants } as Idp;
  idp.server = await mockServer((r) => {
    if (r.path === "/.well-known/openid-configuration")
      return {
        body: {
          issuer: idp.url,
          authorization_endpoint: `${idp.url}/authorize`,
          token_endpoint: `${idp.url}/token`,
          jwks_uri: `${idp.url}/jwks`,
        },
      };
    if (r.path === "/jwks")
      return {
        body: { keys: [{ ...rsa.publicKey.export({ format: "jwk" }), kid: "k1", use: "sig", alg: "RS256" }] },
      };
    if (r.path === "/token" && r.method === "POST") {
      const form = new URLSearchParams(r.body);
      const g = grants.get(form.get("code") ?? "");
      if (
        !g ||
        b64url(
          createHash("sha256")
            .update(form.get("code_verifier") ?? "")
            .digest(),
        ) !== g.challenge
      )
        return { status: 400, body: { error: "invalid_grant" } };
      const now = Math.floor(Date.now() / 1000);
      const payload = {
        iss: idp.url,
        sub: g.sub,
        aud: CLIENT_ID,
        exp: now + 300,
        iat: now,
        nonce: g.nonce,
        email: g.email,
        email_verified: true,
      };
      const input = `${b64url(JSON.stringify({ alg: "RS256", kid: "k1", typ: "JWT" }))}.${b64url(JSON.stringify(payload))}`;
      const idToken = `${input}.${b64url(sign("sha256", Buffer.from(input), rsa.privateKey))}`;
      return { body: { access_token: "at", token_type: "Bearer", id_token: idToken } };
    }
    return { status: 404, body: {} };
  });
  idp.url = idp.server.url;
  return idp;
}

beforeAll(async () => {
  slack = await mockServer((r) =>
    r.path === "/oauth.v2.access"
      ? { body: { ok: true, access_token: "xoxb-attacker", team: { id: "TATTACK", name: "Attacker WS" } } }
      : { status: 404, body: { ok: false } },
  );
  idpA = await startIdp();
  idpB = await startIdp();
  cloud = await startCloud({
    SLACK_API_URL: slack.url,
    SLACK_CLIENT_ID: "cid",
    SLACK_CLIENT_SECRET: "csecret",
    SECRETS_KEY: "test-secrets-key-0123456789abcdefghij",
  });
}, 120_000);
afterAll(async () => {
  await cloud?.close();
  await slack?.close();
  await idpA?.server.close();
  await idpB?.server.close();
});

async function invite(by: Session, org: string, login: string, role: "admin" | "member") {
  const r = await by.call("POST", `/v1/orgs/${org}/invites`, { githubLogin: login, role });
  expect(r.status).toBe(201);
  const { id, url } = (await r.json()) as { id: string; url: string };
  return { id, token: url.split("/invite/")[1]! };
}

/** An org with an owner and an admin (who joined through an invite). */
async function orgWithAdmin(slug: string, ids: [number, number]) {
  const owner = await cloud.signIn(ids[0], `${slug}-own`);
  const admin = await cloud.signIn(ids[1], `${slug}-adm`);
  expect((await owner.call("POST", "/v1/orgs", { slug, name: slug })).status).toBe(201);
  await cloud.setPlan(slug, "enterprise"); // SSO, SCIM and domains are Enterprise
  const { token } = await invite(owner, slug, `${slug}-adm`, "admin");
  expect((await admin.call("POST", "/v1/invites/accept", { token })).status).toBe(200);
  return { owner, admin };
}

const connection = (idp: Idp, domain: string) => ({
  issuer: idp.url,
  clientId: CLIENT_ID,
  clientSecret: CLIENT_SECRET,
  allowedDomains: [domain],
});

async function scimToken(owner: Session, org: string) {
  const r = await owner.call("POST", `/v1/orgs/${org}/scim/token`);
  expect(r.status).toBe(201);
  return ((await r.json()) as { token: string }).token;
}

const scim = (token: string, method: string, path: string, body?: unknown) =>
  fetch(`${cloud.url}/v1/scim/v2${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/scim+json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

/** Start → the IdP signs `email` in as `sub` → callback; the callback's response and the session cookie, if any. */
async function ssoSignIn(idp: Idp, org: string, sub: string, email: string) {
  const start = await fetch(`${cloud.url}/v1/auth/sso/start`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: APP, ...newClient() },
    body: new URLSearchParams({ org }),
  });
  expect(start.status).toBe(302);
  const q = new URL(start.headers.get("location")!).searchParams;
  const cookie = start.headers
    .getSetCookie()
    .find((c) => c.startsWith("lk_sso="))!
    .split(";")[0]!;
  const code = randomUUID();
  idp.grants.set(code, { nonce: q.get("nonce")!, challenge: q.get("code_challenge")!, sub, email });
  const callback = await fetch(`${cloud.url}/v1/auth/sso/callback?code=${code}&state=${q.get("state")}`, {
    redirect: "manual",
    headers: { Cookie: cookie, ...newClient() },
  });
  const session = callback.headers
    .getSetCookie()
    .find((c) => c.startsWith("lk_session="))
    ?.split(";")[0];
  return { callback, session };
}

async function me(cookie: string) {
  return (await (await fetch(`${cloud.url}/v1/me`, { headers: { Cookie: cookie } })).json()) as {
    user: { id: string; login: string };
    csrf: string;
  };
}

const memberIds = async (owner: Session, org: string) =>
  (
    (await (await owner.call("GET", `/v1/orgs/${org}/members`)).json()) as {
      members: { id: string; login: string; role: string }[];
    }
  ).members;

describe("SSO, SCIM and domains: owners only (AUTHZ-1)", () => {
  it("refuses an admin who tries to repoint SSO, mint or rotate the SCIM token, or change verified domains", async () => {
    const { owner, admin } = await orgWithAdmin("corp", [84001, 84002]);
    const forbidden = async (r: Promise<Response>) => {
      const res = await r;
      expect(res.status).toBe(403);
      expect((await errorOf(res)).code).toBe("forbidden");
    };
    await forbidden(admin.call("PUT", "/v1/orgs/corp/sso", connection(idpB, "corp.example")));
    await forbidden(admin.call("DELETE", "/v1/orgs/corp/sso"));
    await forbidden(admin.call("POST", "/v1/orgs/corp/scim/token"));
    await forbidden(admin.call("DELETE", "/v1/orgs/corp/scim"));
    await forbidden(admin.call("POST", "/v1/orgs/corp/domains", { domain: "corp.example" }));
    // The owner can; then an admin can't verify or remove the domain either.
    expect((await owner.call("PUT", "/v1/orgs/corp/sso", connection(idpA, "corp.example"))).status).toBe(200);
    expect((await owner.call("POST", "/v1/orgs/corp/domains", { domain: "corp.example" })).status).toBe(201);
    await forbidden(admin.call("POST", "/v1/orgs/corp/domains/corp.example/verify"));
    await forbidden(admin.call("DELETE", "/v1/orgs/corp/domains/corp.example"));
    // Admins still read the SSO status.
    expect((await admin.call("GET", "/v1/orgs/corp/sso")).status).toBe(200);
  });

  it("links a provisioned person only to the issuer they were provisioned under, even after the owner repoints SSO", async () => {
    const owner = await cloud.signIn(84101, "bind-own");
    expect((await owner.call("POST", "/v1/orgs", { slug: "bind", name: "Bind" })).status).toBe(201);
    await cloud.setPlan("bind", "enterprise"); // SSO, SCIM and domains are Enterprise
    expect((await owner.call("PUT", "/v1/orgs/bind/sso", connection(idpA, "bind.example"))).status).toBe(200);
    const token = await scimToken(owner, "bind");
    expect((await scim(token, "POST", "/Users", { userName: "cto@bind.example", active: true })).status).toBe(
      201,
    );
    const cto = (await memberIds(owner, "bind")).find((m) => m.login === "cto@bind.example")!;
    expect((await owner.call("PATCH", `/v1/orgs/bind/members/${cto.id}`, { role: "owner" })).status).toBe(
      200,
    );
    // The connection now points at another IdP: it can't sign in as the CTO (who has never signed in yet)...
    expect((await owner.call("PUT", "/v1/orgs/bind/sso", connection(idpB, "bind.example"))).status).toBe(200);
    const hijack = await ssoSignIn(idpB, "bind", "anything", "cto@bind.example");
    expect(hijack.callback.status).toBe(403);
    expect((await errorOf(hijack.callback)).code).toBe("sso_unbound");
    expect(hijack.session).toBeUndefined();
    // ...while the IdP the directory provisioned them under still signs them in as themselves.
    expect((await owner.call("PUT", "/v1/orgs/bind/sso", connection(idpA, "bind.example"))).status).toBe(200);
    const real = await ssoSignIn(idpA, "bind", "cto-sub", "cto@bind.example");
    expect(real.callback.status).toBe(302);
    expect((await me(real.session!)).user.id).toBe(cto.id);
  });

  it("lets the org's first SSO connection adopt people the directory provisioned before SSO existed", async () => {
    const owner = await cloud.signIn(84201, "early-own");
    expect((await owner.call("POST", "/v1/orgs", { slug: "early", name: "Early" })).status).toBe(201);
    await cloud.setPlan("early", "enterprise"); // SSO, SCIM and domains are Enterprise
    const token = await scimToken(owner, "early");
    expect(
      (await scim(token, "POST", "/Users", { userName: "ann@early.example", active: true })).status,
    ).toBe(201);
    const ann = (await memberIds(owner, "early")).find((m) => m.login === "ann@early.example")!;
    expect((await owner.call("PUT", "/v1/orgs/early/sso", connection(idpA, "early.example"))).status).toBe(
      200,
    );
    const signedIn = await ssoSignIn(idpA, "early", "ann-sub", "ann@early.example");
    expect(signedIn.callback.status).toBe(302);
    expect((await me(signedIn.session!)).user.id).toBe(ann.id);
  });
});

describe("removing owners (AUTHZ-2)", () => {
  it("lets only owners remove an owner, as for role changes", async () => {
    const { owner, admin } = await orgWithAdmin("rmorg", [81001, 81003]);
    const second = await cloud.signIn(81002, "rmorg-own2");
    const { token } = await invite(owner, "rmorg", "rmorg-own2", "admin");
    expect((await second.call("POST", "/v1/invites/accept", { token })).status).toBe(200);
    expect(
      (await owner.call("PATCH", `/v1/orgs/rmorg/members/${second.userId}`, { role: "owner" })).status,
    ).toBe(200);
    expect(
      (await admin.call("PATCH", `/v1/orgs/rmorg/members/${second.userId}`, { role: "member" })).status,
    ).toBe(403);
    const removed = await admin.call("DELETE", `/v1/orgs/rmorg/members/${second.userId}`);
    expect(removed.status).toBe(403);
    expect((await memberIds(owner, "rmorg")).some((m) => m.id === second.userId)).toBe(true);
    // An admin can still leave, and an owner can remove another owner.
    expect((await owner.call("DELETE", `/v1/orgs/rmorg/members/${second.userId}`)).status).toBe(200);
    expect((await admin.call("DELETE", `/v1/orgs/rmorg/members/${admin.userId}`)).status).toBe(200);
  });
});

describe("Slack install (AUTHZ-3)", () => {
  it("can't be started with an org-scoped or non-admin token", async () => {
    const o = await cloud.signIn(82001, "slackown");
    expect((await o.call("POST", "/v1/orgs", { slug: "slk", name: "Slk" })).status).toBe(201);
    const mint = async (scopes: string[], org?: string) =>
      (
        (await (
          await o.call("POST", "/v1/tokens", { name: "t", scopes, ...(org ? { org } : {}) })
        ).json()) as {
          token: string;
        }
      ).token;
    const install = (token: string) =>
      fetch(`${cloud.url}/v1/orgs/slk/slack/install`, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: "manual",
      });
    expect((await install(await mint(["ci"], "slk"))).status).toBe(403);
    expect((await install(await mint(["admin"], "slk"))).status).toBe(403);
    expect((await install(await mint(["read"]))).status).toBe(403);
    expect((await install(await mint(["admin"]))).status).toBe(302);
    // And a state started with a token can't be finished without the admin's own browser session.
    const started = await install(await mint(["admin"]));
    const state = new URL(started.headers.get("location")!).searchParams.get("state")!;
    const nonce = (started.headers.get("set-cookie") ?? "").split(";")[0]!;
    const done = await fetch(
      `${cloud.url}/v1/slack/oauth/callback?code=x&state=${encodeURIComponent(state)}`,
      {
        headers: { Cookie: nonce },
        redirect: "manual",
      },
    );
    expect(done.status).toBe(403);
    expect(await (await o.call("GET", "/v1/orgs/slk/slack")).json()).toMatchObject({ installed: false });
  });
});

describe("invites (AUTHZ-4, AUTHZ-6)", () => {
  it("go only to a GitHub account, never to a SCIM or SSO user whose login matches", async () => {
    // An attacker's own org with SSO through their IdP, and a directory user named like the victim's GitHub login.
    const a = await cloud.signIn(83001, "mallory");
    expect((await a.call("POST", "/v1/orgs", { slug: "evil", name: "Evil" })).status).toBe(201);
    await cloud.setPlan("evil", "enterprise"); // SSO, SCIM and domains are Enterprise
    expect((await a.call("PUT", "/v1/orgs/evil/sso", connection(idpA, "evil.example"))).status).toBe(200);
    const token = await scimToken(a, "evil");
    const created = (await (
      await scim(token, "POST", "/Users", { userName: "victim-gh", active: true })
    ).json()) as {
      id: string;
    };
    expect(
      (
        await scim(token, "PATCH", `/Users/${created.id}`, {
          Operations: [{ op: "replace", path: "userName", value: "x@evil.example" }],
        })
      ).status,
    ).toBe(200);
    const signedIn = await ssoSignIn(idpA, "evil", "s1", "x@evil.example");
    expect(signedIn.callback.status).toBe(302);
    const session = await me(signedIn.session!);
    expect(session.user.login).toBe("victim-gh");
    // The victim org invites the real GitHub user victim-gh, and the link leaks.
    const vo = await cloud.signIn(83002, "victimowner");
    expect((await vo.call("POST", "/v1/orgs", { slug: "victimorg", name: "V" })).status).toBe(201);
    await cloud.setPlan("victimorg", "enterprise"); // SSO, SCIM and domains are Enterprise
    const inv = await invite(vo, "victimorg", "victim-gh", "admin");
    const accepted = await fetch(`${cloud.url}/v1/invites/accept`, {
      method: "POST",
      headers: {
        Cookie: signedIn.session!,
        "X-CSRF-Token": session.csrf,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ token: inv.token }),
    });
    expect(accepted.status).toBe(404);
    expect((await memberIds(vo, "victimorg")).map((m) => m.login)).toEqual(["victimowner"]);
    // The GitHub account itself still can.
    const real = await cloud.signIn(83003, "victim-gh");
    expect((await real.call("POST", "/v1/invites/accept", { token: inv.token })).status).toBe(200);
  });

  it("can be withdrawn by an owner or admin, and lapse when the admin who sent them loses the role", async () => {
    const { owner, admin } = await orgWithAdmin("inv", [86001, 86002]);
    const member = await cloud.signIn(86003, "inv-mem");
    const forMember = await invite(owner, "inv", "inv-mem", "member");
    expect((await member.call("POST", "/v1/invites/accept", { token: forMember.token })).status).toBe(200);
    // Withdrawn: members can't, admins can; the link stops working and the withdrawal is audited.
    const withdrawn = await invite(admin, "inv", "inv-late", "member");
    expect((await member.call("DELETE", `/v1/orgs/inv/invites/${withdrawn.id}`)).status).toBe(403);
    expect((await admin.call("DELETE", `/v1/orgs/inv/invites/${withdrawn.id}`)).status).toBe(200);
    expect((await admin.call("DELETE", `/v1/orgs/inv/invites/${withdrawn.id}`)).status).toBe(404);
    const late = await cloud.signIn(86004, "inv-late");
    expect((await late.call("POST", "/v1/invites/accept", { token: withdrawn.token })).status).toBe(404);
    const audit = (await (
      await owner.call("GET", "/v1/orgs/inv/audit?type=member.invite_revoke")
    ).json()) as {
      events: { actor: string }[];
    };
    expect(audit.events).toEqual([expect.objectContaining({ actor: admin.userId })]);
    // An admin about to be removed invites a second account of theirs; once removed, the invite is dead.
    const backdoor = await invite(admin, "inv", "inv-alt", "admin");
    expect((await owner.call("DELETE", `/v1/orgs/inv/members/${admin.userId}`)).status).toBe(200);
    const alt = await cloud.signIn(86005, "inv-alt");
    expect((await alt.call("POST", "/v1/invites/accept", { token: backdoor.token })).status).toBe(404);
    expect((await memberIds(owner, "inv")).map((m) => m.login).sort()).toEqual(["inv-mem", "inv-own"]);
  });
});
