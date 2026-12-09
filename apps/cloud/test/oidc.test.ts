// The GitHub Action's sign-in with its run's OIDC token (ADR 0038), through the real Worker, against a mock issuer
// that signs tokens as GitHub does: what's refused before anything is stored, the approve-once flow, what an exchanged
// token may reach, and that removing the approval ends it.
import { repoIdFromRemote } from "@lanekeeper/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, type Cloud, type Session, startCloud } from "./harness.ts";
import { type MockServer, mockServer } from "./mock-server.ts";

let cloud: Cloud;
let issuer: MockServer;
let owner: Session;
let signer: CryptoKeyPair;
let stranger: CryptoKeyPair;

const b64url = (bytes: Uint8Array | string) =>
  Buffer.from(typeof bytes === "string" ? bytes : bytes).toString("base64url");

async function jwt(claims: Record<string, unknown>, key = signer.privateKey, kid = "k1") {
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
  const body = b64url(JSON.stringify(claims));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(new Uint8Array(sig))}`;
}

const now = () => Math.floor(Date.now() / 1000);
const claims = (extra: Record<string, unknown> = {}) => ({
  iss: issuer.url,
  aud: "lanekeeper",
  iat: now(),
  nbf: now() - 5,
  exp: now() + 300,
  repository: "acme/app",
  repository_id: "456",
  repository_owner_id: "65",
  event_name: "pull_request",
  workflow: "Lanekeeper",
  ...extra,
});
const exchange = (token: string, org = "acme") =>
  fetch(`${cloud.url}/v1/auth/github-oidc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ org, token }),
  });
const code = async (r: Response) => ((await r.json()) as { error?: { code: string } }).error?.code;
const link = async (name: string) =>
  (
    (await (
      await owner.call("POST", "/v1/orgs/acme/repos", {
        repoKey: repoIdFromRemote(`https://github.com/${name}`),
        displayName: name,
      })
    ).json()) as { repo: { id: string } }
  ).repo.id;

beforeAll(async () => {
  const gen = () =>
    crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    ) as Promise<CryptoKeyPair>;
  signer = await gen();
  stranger = await gen();
  const jwk = await crypto.subtle.exportKey("jwk", signer.publicKey);
  issuer = await mockServer((r) => {
    if (r.path === "/.well-known/openid-configuration")
      return { body: { issuer: issuer.url, jwks_uri: `${issuer.url}/jwks` } };
    if (r.path === "/jwks") return { body: { keys: [{ ...jwk, kid: "k1", use: "sig", alg: "RS256" }] } };
    return { status: 404, body: {} };
  });
  cloud = await startCloud({
    SECRETS_KEY: "test-secrets-key-0123456789abcdefghij",
    GITHUB_OIDC_ISSUER: issuer.url,
  });
  owner = await cloud.signIn(8801, "olga");
  await owner.call("POST", "/v1/orgs", { slug: "acme", name: "Acme" });
}, 120_000);
afterAll(async () => {
  await cloud?.close();
  await issuer?.close();
});

describe("GitHub Actions sign-in (ADR 0038)", () => {
  it("refuses a token GitHub didn't sign, or one for another audience, expired, or from an event the Action skips", async () => {
    expect((await exchange(await jwt(claims(), stranger.privateKey))).status).toBe(401);
    expect(await code(await exchange(await jwt(claims({ aud: "https://github.com/acme" }))))).toBe(
      "invalid_token",
    );
    expect((await exchange(await jwt(claims({ exp: now() - 600 })))).status).toBe(401);
    expect((await exchange(await jwt(claims({ event_name: "dynamic" })))).status).toBe(401);
    expect((await exchange("not.a.jwt-at-all-really")).status).toBe(401);
  });

  it("says a repository isn't linked, without recording anything", async () => {
    const r = await exchange(await jwt(claims({ repository: "acme/unlinked", repository_id: "999" })));
    expect(r.status).toBe(403);
    expect(await code(r)).toBe("not_linked");
    const state = (await (await owner.call("GET", "/v1/orgs/acme/github-actions")).json()) as {
      pending: unknown[];
    };
    expect(state.pending).toEqual([]);
  });

  it("asks an admin to approve the first run, then signs later runs in for one repository and the ci scope", async () => {
    const app = await link("acme/app");
    const other = await link("acme/other");
    const first = await exchange(await jwt(claims()));
    expect(first.status).toBe(403);
    expect(await code(first)).toBe("oidc_not_approved");
    const state = (await (await owner.call("GET", "/v1/orgs/acme/github-actions")).json()) as {
      pending: { github_repository_id: string; repository: string; workflow: string }[];
    };
    expect(state.pending).toEqual([
      expect.objectContaining({
        github_repository_id: "456",
        repository: "acme/app",
        workflow: "Lanekeeper",
      }),
    ]);
    expect((await owner.call("POST", "/v1/orgs/acme/github-actions/456/approve")).status).toBe(200);

    const ok = await exchange(await jwt(claims()));
    expect(ok.status).toBe(200);
    const { token, repoId, expiresAt } = (await ok.json()) as {
      token: string;
      repoId: string;
      expiresAt: string;
    };
    expect(token).toMatch(/^lk_gha_/);
    expect(repoId).toBe(app);
    expect(Date.parse(expiresAt) - Date.now()).toBeGreaterThan(3500_000);
    // Its own repository and the org's policy; never another repository, and nothing beyond `ci`.
    const repos = (await (await api(cloud, token, "GET", "/v1/orgs/acme/repos")).json()) as {
      repos: { id: string }[];
    };
    expect(repos.repos.map((r) => r.id)).toEqual([app]);
    expect((await api(cloud, token, "GET", `/v1/repos/${app}/consumers`)).status).toBe(200);
    expect((await api(cloud, token, "GET", `/v1/repos/${other}/consumers`)).status).toBe(404);
    expect((await api(cloud, token, "GET", "/v1/orgs/acme/policy")).status).toBe(200);
    expect((await api(cloud, token, "POST", "/v1/tokens", { name: "x", scopes: ["admin"] })).status).toBe(
      403,
    );
    expect((await api(cloud, token, "GET", "/v1/orgs/acme/github-actions")).status).toBe(403);
    // A token edited by hand doesn't verify.
    const [body, mac] = token.slice("lk_gha_".length).split(".");
    const forged = `lk_gha_${Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(body!, "base64url").toString()), r: other }),
    ).toString("base64url")}.${mac}`;
    expect((await api(cloud, forged, "GET", `/v1/repos/${other}/consumers`)).status).toBe(401);
  });

  it("asks again when the repository changed owner, and ends every token when the approval is removed", async () => {
    const moved = await exchange(await jwt(claims({ repository_owner_id: "66" })));
    expect(await code(moved)).toBe("oidc_not_approved");
    const { token } = (await (await exchange(await jwt(claims()))).json()) as { token: string };
    expect((await api(cloud, token, "GET", "/v1/orgs/acme/policy")).status).toBe(200);
    expect((await owner.call("DELETE", "/v1/orgs/acme/github-actions/456")).status).toBe(200);
    expect((await api(cloud, token, "GET", "/v1/orgs/acme/policy")).status).toBe(401);
    expect(await code(await exchange(await jwt(claims())))).toBe("oidc_not_approved");
  });
});
