// The self-hosted Lanekeeper server end to end: start it with an ephemeral SQLite DB, exercise the same API
// routes the cloud serves (auth, orgs, tokens, repos, billing), and the room WebSocket's authentication. Team sync
// across two machines is in sync.test.ts.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MAX_DAILY_BATCHES, type RunningServer, runDailyBatches, startServer } from "../src/main.ts";

let server: RunningServer;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

beforeAll(async () => {
  const port = await freePort();
  server = await startServer({
    port,
    databasePath: ":memory:",
    apiUrl: `http://127.0.0.1:${port}`,
    appUrl: "http://localhost:4321",
    // Stray variables named like bindings must not replace them: every route below fails if they did.
    env: { DEV_LOGIN: "1", DB: "not-a-database", ROOM: "not-a-room", API_URL: "https://elsewhere.example" },
    seatSyncIntervalMs: 0,
  });
}, 60_000);
afterAll(async () => {
  await server?.close();
});

/** Local-dev sign-in: returns the session cookie and a caller bound to it. */
async function signIn(login: string): Promise<{
  cookie: string;
  csrf: string;
  call: (method: string, path: string, body?: unknown) => Promise<Response>;
}> {
  const res = await fetch(`${server.url}/v1/auth/dev-login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ githubId: Math.floor(Math.random() * 1_000_000), login }),
  });
  if (!res.ok) throw new Error(`dev-login ${res.status}: ${await res.text()}`);
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
  const { csrf } = (await res.json()) as { csrf: string };
  const call = (method: string, path: string, body?: unknown) =>
    fetch(`${server.url}${path}`, {
      method,
      headers: {
        Cookie: cookie,
        "X-CSRF-Token": csrf,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  return { cookie, csrf, call };
}

describe("self-hosted Lanekeeper server", () => {
  it("serves health, config, and the HTTP routes the cloud serves", async () => {
    expect(await (await fetch(`${server.url}/v1/health`)).json()).toEqual({ ok: true });
    const config = (await (await fetch(`${server.url}/v1/auth/config`)).json()) as {
      github: boolean;
      devLogin: boolean;
    };
    expect(config).toEqual({
      github: false,
      devLogin: true,
      sso: false,
      appUrl: expect.stringMatching(/^https?:\/\//),
    });

    const owner = await signIn("owner");
    const orgRes = (await (await owner.call("POST", "/v1/orgs", { slug: "acme", name: "Acme" })).json()) as {
      org: { id: string };
    };
    expect(orgRes.org.id).toMatch(/.+/);

    // Mint an API token with sync scope — same code path the device flow uses.
    const token = (
      (await (await owner.call("POST", "/v1/tokens", { name: "daemon", scopes: ["sync"] })).json()) as {
        token: string;
      }
    ).token;
    expect(token).toMatch(/^lk_live_/);

    // Link a repository.
    const repo = (
      (await (
        await fetch(`${server.url}/v1/orgs/acme/repos`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ repoKey: "aa".repeat(16), displayName: "acme/app" }),
        })
      ).json()) as { repo: { id: string } }
    ).repo;
    expect(repo.id).toMatch(/.+/);

    // Every org on the self-host is Enterprise (the license sets seats, not features), trial or not.
    const billing = (await (await owner.call("GET", "/v1/orgs/acme/billing")).json()) as {
      billing: { effectivePlan: string; status: string };
    };
    expect(billing.billing).toMatchObject({ effectivePlan: "enterprise", status: "trialing" });

    // No machine has synced yet: the overview's live counts are zero.
    const overview = (await (await owner.call("GET", "/v1/orgs/acme/overview")).json()) as {
      repos: { live: { lanes: number; agents: number } }[];
    };
    expect(overview.repos).toHaveLength(1);
    expect(overview.repos[0]!.live).toEqual({ lanes: 0, agents: 0, openHigh: 0, openWarn: 0 });
  });

  it("authenticates room WebSockets as the cloud does", async () => {
    const owner = await signIn("op2");
    await owner.call("POST", "/v1/orgs", { slug: "beta", name: "Beta" });
    await owner.call("POST", "/v1/orgs", { slug: "gamma", name: "Gamma" });
    const mint = async (org?: string) =>
      (
        (await (
          await owner.call("POST", "/v1/tokens", { name: "sync", scopes: ["sync"], ...(org ? { org } : {}) })
        ).json()) as { token: string }
      ).token;
    const token = await mint();
    const gammaOnly = await mint("gamma");
    const linked = (
      (await (
        await fetch(`${server.url}/v1/orgs/beta/repos`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ repoKey: "bb".repeat(16), displayName: "beta/app" }),
        })
      ).json()) as { repo: { id: string } }
    ).repo;
    // Without Upgrade the route says so.
    const probe = await fetch(`${server.url}/v1/repos/${linked.id}/room`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(probe.status).toBe(400);
    expect(((await probe.json()) as { error: { code: string } }).error.code).toBe("upgrade_required");

    const roomUrl = `${server.url.replace("http", "ws")}/v1/repos/${linked.id}/room`;
    const open = (headers: Record<string, string>) =>
      new Promise<WebSocket | null>((resolve) => {
        const ws = new WebSocket(roomUrl, { headers } as never);
        ws.addEventListener("open", () => resolve(ws));
        ws.addEventListener("error", () => resolve(null));
      });
    // No token, or a token scoped to another org: the handshake is refused.
    expect(await open({})).toBeNull();
    expect(await open({ Authorization: `Bearer ${gammaOnly}` })).toBeNull();
    // A browser session needs the dashboard's Origin.
    expect(await open({ Cookie: owner.cookie, Origin: "https://evil.example" })).toBeNull();

    const ws = await open({ Authorization: `Bearer ${token}` });
    expect(ws).not.toBeNull();
    const reply = new Promise<{ type: string; id?: string }>((resolve) =>
      ws!.addEventListener("message", (e) => resolve(JSON.parse(String(e.data)))),
    );
    ws!.send(JSON.stringify({ type: "ping", id: "p1" }));
    expect(await reply).toMatchObject({ type: "pong", id: "p1" });
    ws!.close();

    // A client that hangs up mid-handshake doesn't take the server down.
    const { connect } = await import("node:net");
    const { port } = new URL(server.url);
    for (let i = 0; i < 5; i++) {
      const raw = connect(Number(port), "127.0.0.1");
      raw.on("error", () => {});
      raw.write(
        `GET /v1/repos/${linked.id}/room HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\n` +
          `Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n` +
          `Authorization: Bearer ${token}\r\n\r\n`,
      );
      raw.resetAndDestroy();
    }
    await new Promise((r) => setTimeout(r, 200));
    expect((await fetch(`${server.url}/v1/health`)).status).toBe(200);
  });

  it("takes a breaking CI report (whose Slack alert runs after the response) and returns a request id", async () => {
    const owner = await signIn("op3");
    await owner.call("POST", "/v1/orgs", { slug: "delta", name: "Delta" });
    const token = (
      (await (
        await owner.call("POST", "/v1/tokens", { name: "ci", scopes: ["ci", "sync"], org: "delta" })
      ).json()) as {
        token: string;
      }
    ).token;
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const repo = (
      (await (
        await fetch(`${server.url}/v1/orgs/delta/repos`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ repoKey: "dd".repeat(16), displayName: "delta/app" }),
        })
      ).json()) as { repo: { id: string } }
    ).repo;
    const res = await fetch(`${server.url}/v1/repos/${repo.id}/ci-report`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        prNumber: 3,
        headSha: "b".repeat(40),
        verdict: "breaks",
        report: { summary: "R2" },
      }),
    });
    expect(res.status).toBe(201);
    expect(res.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("rate-limits by the socket address, ignoring client-sent IP headers", async () => {
    // Without trustProxy, cf-connecting-ip and x-forwarded-for come from the client, so a fresh value per request
    // must not buy a fresh bucket: the sixth device-flow start in a burst is refused.
    const start = (i: number) =>
      fetch(`${server.url}/v1/auth/device/start`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "cf-connecting-ip": `203.0.113.${i}`,
          "x-forwarded-for": `198.51.100.${i}`,
        },
        body: JSON.stringify({ clientName: "spoof" }),
      });
    for (let i = 1; i <= 5; i++) expect((await start(i)).status).toBe(200);
    const over = await start(6);
    expect(over.status).toBe(429);
    expect(over.headers.get("Retry-After")).toMatch(/^\d+$/);
  });

  it("behind a trusted proxy, limits per client from the proxy's last x-forwarded-for entry", async () => {
    const port = await freePort();
    const proxied = await startServer({
      port,
      databasePath: ":memory:",
      apiUrl: `http://127.0.0.1:${port}`,
      appUrl: "http://localhost:4321",
      trustProxy: true,
      seatSyncIntervalMs: 0,
    });
    try {
      // The proxy appends the real client last; anything before it is whatever the client sent.
      const start = (forged: string, client: string) =>
        fetch(`${proxied.url}/v1/auth/device/start`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-forwarded-for": `${forged}, ${client}` },
          body: JSON.stringify({ clientName: "proxied" }),
        });
      for (let i = 1; i <= 5; i++) expect((await start(`192.0.2.${i}`, "10.9.0.1")).status).toBe(200);
      expect((await start("192.0.2.99", "10.9.0.1")).status).toBe(429);
      // Another client behind the same proxy has its own bucket.
      expect((await start("192.0.2.1", "10.9.0.2")).status).toBe(200);
    } finally {
      await proxied.close();
    }
  });

  it("won't start with dev sign-in behind a trusted proxy, where x-forwarded-for could claim loopback", async () => {
    // Dev sign-in trusts a loopback caller; behind TRUST_PROXY the caller's address is whatever x-forwarded-for
    // says, so any client could send `x-forwarded-for: 127.0.0.1` and sign in as anyone.
    const port = await freePort();
    await expect(
      startServer({
        port,
        databasePath: ":memory:",
        apiUrl: `http://127.0.0.1:${port}`,
        appUrl: "http://localhost:4321",
        env: { DEV_LOGIN: "1" },
        trustProxy: true,
        seatSyncIntervalMs: 0,
      }),
    ).rejects.toThrow(/DEV_LOGIN=1 and TRUST_PROXY=1/);
    // Without the proxy setting, a forged x-forwarded-for is ignored: the socket address decides.
    const local = await startServer({
      port,
      databasePath: ":memory:",
      apiUrl: `http://127.0.0.1:${port}`,
      appUrl: "http://localhost:4321",
      env: { DEV_LOGIN: "1" },
      seatSyncIntervalMs: 0,
    });
    try {
      const r = await fetch(`${local.url}/v1/auth/dev-login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.7" },
        body: JSON.stringify({ githubId: 4242, login: "mallory" }),
      });
      expect(r.status).toBe(200);
    } finally {
      await local.close();
    }
  });

  it("keeps its data on disk across restarts, applying each migration once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lk-server-"));
    const databasePath = join(dir, "lanekeeper.sqlite");
    const boot = async () => {
      const port = await freePort();
      return startServer({
        port,
        databasePath,
        apiUrl: `http://127.0.0.1:${port}`,
        appUrl: "http://localhost:4321",
        env: { DEV_LOGIN: "1" },
        seatSyncIntervalMs: 0,
      });
    };
    try {
      let s = await boot();
      const signIn = await fetch(`${s.url}/v1/auth/dev-login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ githubId: 77, login: "kim" }),
      });
      const cookie = (signIn.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const { csrf } = (await signIn.json()) as { csrf: string };
      const created = await fetch(`${s.url}/v1/orgs`, {
        method: "POST",
        headers: { Cookie: cookie, "X-CSRF-Token": csrf, "Content-Type": "application/json" },
        body: JSON.stringify({ slug: "kept", name: "Kept" }),
      });
      expect(created.status).toBe(201);
      await s.close();
      // A second start on the same file used to crash ("table users already exists").
      s = await boot();
      const orgs = (await (await fetch(`${s.url}/v1/orgs`, { headers: { Cookie: cookie } })).json()) as {
        orgs: { slug: string }[];
      };
      expect(orgs.orgs.map((o) => o.slug)).toEqual(["kept"]);
      await s.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports an unexpected error to Sentry with the route pattern and request id, and nothing else", async () => {
    const { mockServer } = await import("../../cloud/test/mock-server.ts");
    const sentry = await mockServer(() => ({ body: { id: "e1" } }));
    const port = await freePort();
    const s = await startServer({
      port,
      databasePath: ":memory:",
      apiUrl: `http://127.0.0.1:${port}`,
      appUrl: "http://localhost:4321",
      env: {
        DEV_LOGIN: "1",
        SENTRY_DSN: `${sentry.url.replace("://", "://pubkey@")}/42`,
        SENTRY_ENVIRONMENT: "test",
      },
      seatSyncIntervalMs: 0,
    });
    try {
      const login = await fetch(`${s.url}/v1/auth/dev-login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ githubId: 77, login: "erin" }),
      });
      const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
      // Break the database under the API, then ask for something that needs it.
      const db = s.env.DB as unknown as { prepare(q: string): { bind(): { run(): Promise<unknown> } } };
      await db.prepare("DROP TABLE memberships").bind().run();
      const res = await fetch(`${s.url}/v1/orgs?secret=hunter2`, { headers: { Cookie: cookie } });
      expect(res.status).toBe(500);
      const requestId = res.headers.get("x-request-id");
      for (let i = 0; i < 50 && sentry.requests.length === 0; i++)
        await new Promise((r) => setTimeout(r, 20));
      const [report] = sentry.requests;
      expect(report?.path).toBe("/api/42/envelope/?sentry_version=7&sentry_key=pubkey");
      const event = JSON.parse(report!.body.split("\n")[2]!) as {
        environment: string;
        tags: Record<string, string>;
        exception: { values: { value: string }[] };
      };
      expect(event.environment).toBe("test");
      expect(event.tags).toEqual({ route: "GET /v1/orgs", request_id: requestId });
      expect(event.exception.values[0]!.value).toMatch(/memberships/);
      // No query string, cookie or user in the report.
      expect(report!.body).not.toContain("hunter2");
      expect(report!.body).not.toContain(cookie.split("=")[1]!);
      expect(report!.body).not.toContain("erin");
    } finally {
      await s.close();
      await sentry.close();
    }
  });
});

describe("daily jobs", () => {
  it("stops after a bounded number of batches when an org never gets marked done", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let calls = 0;
    const stuck = async () => {
      calls++;
      return { remaining: true };
    };
    expect(await runDailyBatches(stuck)).toBe(MAX_DAILY_BATCHES);
    expect(calls).toBe(MAX_DAILY_BATCHES);
    expect(logged).toHaveBeenCalledWith(expect.stringMatching(/stopped after 200 batches/));
    logged.mockRestore();
    let left = 3;
    expect(await runDailyBatches(async () => ({ remaining: --left > 0 }))).toBe(3);
  });
});
