import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, type Cloud, startCloud } from "./harness.ts";

let cloud: Cloud;
beforeAll(async () => {
  cloud = await startCloud();
}, 60_000);
afterAll(() => cloud?.close());

async function deviceToken(githubId: number, login: string) {
  const start = (await (
    await fetch(`${cloud.url}/v1/auth/device/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientName: "lanekeeper cli on test" }),
    })
  ).json()) as { device_code: string; user_code: string; interval: number };
  const poll = () =>
    fetch(`${cloud.url}/v1/auth/device/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceCode: start.device_code }),
    });
  const session = await cloud.signIn(githubId, login);
  return { start, poll, session };
}

/** The API's body limit (MAX_BODY_BYTES in src/app.ts). */
const MAX_BODY_BYTES = 1024 * 1024;

describe("cloud API", () => {
  it("answers health checks and unknown routes in the error shape", async () => {
    expect(await (await fetch(`${cloud.url}/v1/health`)).json()).toEqual({ ok: true });
    const missing = await fetch(`${cloud.url}/v1/nope`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: "not_found" } });
  });

  it("sends security headers and refuses oversized bodies before reading them", async () => {
    const health = await fetch(`${cloud.url}/v1/health`);
    expect(health.headers.get("content-security-policy")).toBe(
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    );
    expect(health.headers.get("x-content-type-options")).toBe("nosniff");
    expect(health.headers.get("x-frame-options")).toBe("DENY");
    expect(health.headers.get("referrer-policy")).toBe("no-referrer");
    expect(health.headers.get("cache-control")).toBe("no-store");
    // Error answers carry them too.
    expect((await fetch(`${cloud.url}/v1/nope`)).headers.get("x-frame-options")).toBe("DENY");
    const big = await fetch(`${cloud.url}/v1/auth/device/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost:4321" },
      body: JSON.stringify({ clientName: "x".repeat(MAX_BODY_BYTES) }),
    });
    expect(big.status).toBe(413);
    // The dashboard can read the refusal (CORS runs before the limits).
    expect(big.headers.get("access-control-allow-origin")).toBe("http://localhost:4321");
    expect(await big.json()).toMatchObject({ error: { code: "too_large" } });
  });

  it("signs a CLI in with the device flow", async () => {
    const { start, poll, session } = await deviceToken(1001, "ana");
    expect(start.user_code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    const pending = await poll();
    expect(pending.status).toBe(400);
    expect(await pending.json()).toMatchObject({ error: { code: "authorization_pending" } });
    const noCsrf = await fetch(`${cloud.url}/v1/auth/device/approve`, {
      method: "POST",
      headers: { Cookie: session.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ userCode: start.user_code }),
    });
    expect(noCsrf.status).toBe(403);
    expect(
      (await session.call("POST", "/v1/auth/device/approve", { userCode: start.user_code.toLowerCase() }))
        .status,
    ).toBe(200);
    const done = await poll();
    expect(done.status).toBe(200);
    const { token } = (await done.json()) as { token: string };
    expect(token).toMatch(/^lk_live_[0-9A-Za-z]{32}$/);
    const me = (await (await api(cloud, token, "GET", "/v1/me")).json()) as { user: { login: string } };
    expect(me.user.login).toBe("ana");
    // A device code works once.
    expect(await (await poll()).json()).toMatchObject({ error: { code: "expired_token" } });
  });

  it("enforces token scopes and org membership", async () => {
    const { start, poll, session } = await deviceToken(1002, "bo");
    await session.call("POST", "/v1/auth/device/approve", { userCode: start.user_code });
    const { token } = (await (await poll()).json()) as { token: string };
    // Device tokens can sync and read, not administer.
    expect((await api(cloud, token, "POST", "/v1/orgs", { slug: "acme", name: "Acme" })).status).toBe(403);
    const created = await session.call("POST", "/v1/orgs", { slug: "acme", name: "Acme" });
    expect(created.status).toBe(201);
    expect((await session.call("POST", "/v1/orgs", { slug: "acme", name: "Again" })).status).toBe(409);
    expect((await session.call("POST", "/v1/orgs", { slug: "Not OK", name: "x" })).status).toBe(400);
    const link = await api(cloud, token, "POST", "/v1/orgs/acme/repos", {
      repoKey: "ab".repeat(16),
      displayName: "acme/app",
    });
    expect(link.status).toBe(201);
    const { repo } = (await link.json()) as { repo: { id: string } };
    const again = (await (
      await api(cloud, token, "POST", "/v1/orgs/acme/repos", { repoKey: "ab".repeat(16), displayName: "x" })
    ).json()) as { repo: { id: string } };
    expect(again.repo.id).toBe(repo.id);
    const stranger = await cloud.signIn(1003, "eve");
    expect((await stranger.call("GET", `/v1/repos/${repo.id}`)).status).toBe(404);
    expect((await stranger.call("GET", "/v1/orgs/acme")).status).toBe(404);
    expect((await api(cloud, "lk_live_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "GET", "/v1/me")).status).toBe(401);
  });

  it("creates and revokes tokens", async () => {
    const session = await cloud.signIn(1004, "cy");
    const res = await session.call("POST", "/v1/tokens", { name: "ci", scopes: ["ci"] });
    const { id, token } = (await res.json()) as { id: string; token: string };
    expect((await api(cloud, token, "GET", "/v1/me")).status).toBe(200);
    expect((await session.call("DELETE", `/v1/tokens/${id}`)).status).toBe(200);
    expect((await api(cloud, token, "GET", "/v1/me")).status).toBe(401);
  });

  it("keeps org-scoped tokens inside their org", async () => {
    const session = await cloud.signIn(1005, "dot");
    await session.call("POST", "/v1/orgs", { slug: "dots", name: "Dots" });
    await session.call("POST", "/v1/orgs", { slug: "other-dots", name: "Other" });
    const { token } = (await (
      await session.call("POST", "/v1/tokens", { name: "scoped", scopes: ["admin"], org: "dots" })
    ).json()) as { token: string };
    expect(
      (await api(cloud, token, "POST", "/v1/tokens", { name: "escape", scopes: ["admin"] })).status,
    ).toBe(403);
    expect((await api(cloud, token, "GET", "/v1/tokens")).status).toBe(403);
    expect((await api(cloud, token, "POST", "/v1/orgs", { slug: "new-dots", name: "x" })).status).toBe(403);
    const orgs = (await (await api(cloud, token, "GET", "/v1/orgs")).json()) as { orgs: { slug: string }[] };
    expect(orgs.orgs.map((o) => o.slug)).toEqual(["dots"]);
    expect((await api(cloud, token, "GET", "/v1/orgs/other-dots/repos")).status).toBe(404);
    // Repository routes check the token's org on their own (memberRepo): the owner's repo in the other org is
    // out of reach for the scoped token, over REST and the room alike.
    const other = (await (
      await session.call("POST", "/v1/orgs/other-dots/repos", {
        repoKey: "cd".repeat(16),
        displayName: "o/app",
      })
    ).json()) as { repo: { id: string } };
    expect((await session.call("GET", `/v1/repos/${other.repo.id}`)).status).toBe(200);
    expect((await api(cloud, token, "GET", `/v1/repos/${other.repo.id}`)).status).toBe(404);
    expect((await api(cloud, token, "GET", `/v1/repos/${other.repo.id}/clashes`)).status).toBe(404);
    expect(
      (
        await api(cloud, token, "POST", `/v1/repos/${other.repo.id}/ci-report`, {
          prNumber: 1,
          headSha: "a".repeat(40),
          verdict: "safe",
          report: {},
        })
      ).status,
    ).toBe(404);
    const opened = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`${cloud.url.replace(/^http/, "ws")}/v1/repos/${other.repo.id}/room`, {
        headers: { Authorization: `Bearer ${token}` },
      } as never);
      ws.addEventListener("open", () => {
        ws.close();
        resolve(true);
      });
      ws.addEventListener("error", () => resolve(false));
    });
    expect(opened).toBe(false);
  });

  it("only lets a browser session open the room from the dashboard", async () => {
    const session = await cloud.signIn(1006, "eli");
    await session.call("POST", "/v1/orgs", { slug: "elis", name: "Elis" });
    const { token } = (await (
      await session.call("POST", "/v1/tokens", { name: "t", scopes: ["sync"] })
    ).json()) as { token: string };
    const { repo } = (await (
      await api(cloud, token, "POST", "/v1/orgs/elis/repos", {
        repoKey: "12".repeat(16),
        displayName: "elis/app",
      })
    ).json()) as { repo: { id: string } };
    const opened = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`${cloud.url.replace(/^http/, "ws")}/v1/repos/${repo.id}/room`, {
        headers: { Cookie: session.cookie, Origin: "https://evil.example" },
      } as never);
      ws.addEventListener("open", () => {
        ws.close();
        resolve(true);
      });
      ws.addEventListener("error", () => resolve(false));
    });
    expect(opened).toBe(false);
  });
});
