// The M13 self-host gate: team sync through the self-hosted server. Two machines, each a separate clone with its
// own engine, store and sync client, see each other's lanes and the R2 clash in under 2 s through the Node room;
// the room arbitrates exclusive claims, an offline machine replays its outbox, the dashboard overview shows the
// live counts, and the room's state survives a server restart.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, SyncClient } from "@lanekeeper/daemon";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { makeRepo } from "../../../e2e/fixtures/make-repo.ts";
import { type RunningServer, startServer } from "../src/main.ts";

const AUTH = "export function login(user: string): boolean {\n  return user.length > 0;\n}\n";
const dataDir = mkdtempSync(join(tmpdir(), "lk-selfhost-"));
let port: number;
let server: RunningServer;
let cookie: string;
let token: string;
let repoId: string;
const cleanups: (() => unknown)[] = [];

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
    s.on("error", reject);
  });
}

const start = () =>
  startServer({
    port,
    databasePath: join(dataDir, "lanekeeper.sqlite"),
    apiUrl: `http://127.0.0.1:${port}`,
    appUrl: "http://localhost:4321",
    env: { DEV_LOGIN: "1" },
    seatSyncIntervalMs: 0,
  });

const call = async (method: string, path: string, body?: unknown, auth = `Bearer ${token}`) =>
  fetch(`${server.url}${path}`, {
    method,
    headers: { Authorization: auth, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

beforeAll(async () => {
  port = await freePort();
  server = await start();
  const res = await fetch(`${server.url}/v1/auth/dev-login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ githubId: 7001, login: "ana" }),
  });
  cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
  const { csrf } = (await res.json()) as { csrf: string };
  const session = (method: string, path: string, body?: unknown) =>
    fetch(`${server.url}${path}`, {
      method,
      headers: { Cookie: cookie, "X-CSRF-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  await session("POST", "/v1/orgs", { slug: "acme", name: "Acme" });
  token = (
    (await (await session("POST", "/v1/tokens", { name: "sync", scopes: ["sync", "read"] })).json()) as {
      token: string;
    }
  ).token;
  repoId = (
    (await (
      await call("POST", "/v1/orgs/acme/repos", { repoKey: "ef".repeat(16), displayName: "acme/app" })
    ).json()) as { repo: { id: string } }
  ).repo.id;
}, 60_000);

afterAll(async () => {
  for (const c of cleanups.reverse()) await c();
  await server?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();

/** A machine: a clone of the shared origin, a worktree lane with `files`, an engine and a sync client. */
async function machine(origin: string, machineId: string, laneName: string, files: Record<string, string>) {
  const root = join(origin, "..", machineId);
  git(join(origin, ".."), "clone", "-q", origin, root);
  const lanePath = join(origin, "..", `${machineId}-lanes`, laneName);
  git(root, "worktree", "add", "-q", "-b", laneName, lanePath);
  const write = (f: Record<string, string>) => {
    for (const [p, c] of Object.entries(f))
      execFileSync("sh", ["-c", `mkdir -p "$(dirname "$1")" && cat > "$1"`, "sh", join(lanePath, p)], {
        input: c,
      });
  };
  write(files);
  const engine = await Engine.open({ repoRoot: root, machineId });
  const sync = new SyncClient({
    link: { apiUrl: server.url, org: "acme", repoId },
    token,
    machineId,
    clientVersion: "0.1.0",
    engine,
    store: engine.store,
    log: () => {},
    shareIntents: false,
    backoff: { minMs: 50, maxMs: 200 },
  });
  engine.onLocalChange = () => sync.publish();
  cleanups.push(() => {
    sync.stop();
    engine.close();
  });
  return { engine, sync, lanePath, write };
}

async function until<T>(what: string, check: () => T | undefined | null | false, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = check();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const overview = async () =>
  (
    (await (await call("GET", "/v1/orgs/acme/overview")).json()) as {
      repos: { live: { lanes: number; openHigh: number } }[];
    }
  ).repos[0]!.live;

describe("team sync through the self-hosted server", () => {
  it("shares lanes and clashes, arbitrates claims, replays offline work, and keeps the room across a restart", async () => {
    const origin = makeRepo({ "src/auth.ts": AUTH });
    cleanups.push(() => origin.cleanup());
    const a = await machine(origin.dir, "mac-a", "moscow", {
      "src/auth.ts": AUTH.replace("login(user: string)", "login(user: string, remember: boolean)"),
    });
    const b = await machine(origin.dir, "mac-b", "berlin", {
      "src/report.ts": 'import { login } from "./auth";\nexport const r = () => login("x");\n',
    });
    a.sync.start();
    b.sync.start();
    await until("both online", () => a.sync.state === "online" && b.sync.state === "online");

    // Each machine sees the other's lane and the R2 clash within 2 s of the second change being published.
    await a.engine.refresh();
    const t0 = performance.now();
    await b.engine.refresh();
    const r2 = (e: Engine) => e.status().clashes.find((c) => c.rule === "R2");
    await until("both machines see the clash", () => r2(a.engine) && r2(b.engine), 2000);
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(
      b.engine
        .status()
        .remoteLanes.map((l) => l.label)
        .sort(),
    ).toEqual(["main (ana)", "moscow (ana)"]);

    // Exclusive claims are arbitrated by the room across machines.
    const mine = await a.engine.claim({
      cwd: a.lanePath,
      target: { type: "path", glob: "src/auth*" },
      intent: "sessions",
      mode: "exclusive",
    });
    expect(mine.ok).toBe(true);
    const theirs = await b.engine.claim({
      cwd: b.lanePath,
      target: { type: "symbol", symbolId: "ts:src/auth.ts#login" },
      intent: "also",
      mode: "exclusive",
    });
    expect(theirs).toMatchObject({ ok: false, conflict: { laneLabel: expect.stringMatching(/^moscow/) } });

    // Machine B goes offline, keeps working, and catches up on reconnect.
    b.sync.stop();
    b.write({ "src/extra.ts": 'import { login } from "./auth";\nexport const e = () => login("y");\n' });
    await b.engine.refresh();
    expect(b.engine.store.peekOutbox(10).length).toBeGreaterThan(0);
    b.sync.start();
    await until("A sees B's offline work", () =>
      a.engine.status().remoteLanes.find((l) => l.changedFiles === 2),
    );
    await until("B's outbox drained", () => b.engine.store.peekOutbox(10).length === 0);

    // The dashboard overview reads the live room.
    const live = await overview();
    expect(live.lanes).toBeGreaterThanOrEqual(4);
    expect(live.openHigh).toBeGreaterThanOrEqual(1);

    // A restart keeps the room (its own SQLite file beside the database), and the machines reconnect to it.
    a.sync.stop();
    b.sync.stop();
    await server.close();
    server = await start();
    expect(await overview()).toEqual(live);
    a.sync.start();
    await until("A reconnects after the restart", () => a.sync.state === "online", 10_000);
  }, 60_000);

  it("keeps a live room socket open past the trial: a self-hosted server's orgs are Enterprise", async () => {
    const ws = new WebSocket(`${server.url.replace("http", "ws")}/v1/repos/${repoId}/room`, {
      headers: { Authorization: `Bearer ${token}` },
    } as never);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("room refused")));
    });
    let closedWith: number | null = null;
    ws.addEventListener("close", (e) => (closedWith = e.code));
    const pong = new Promise<void>((resolve) =>
      ws.addEventListener("message", (e) => {
        if ((JSON.parse(String(e.data)) as { type: string; id?: string }).id === "p-after-trial") resolve();
      }),
    );
    // The trial would have ended; the next access re-check (every 60 s) still finds the org allowed, because the
    // license sets seats here, not features (there's no billing provider to renew a plan).
    const db = server.env.DB as unknown as {
      prepare(q: string): { bind(...p: unknown[]): { run(): Promise<unknown> } };
    };
    await db
      .prepare("UPDATE orgs SET trial_ends_at = ? WHERE slug = 'acme'")
      .bind("2000-01-01T00:00:00.000Z")
      .run();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 61_000);
      ws.send(JSON.stringify({ type: "ping", id: "p-after-trial" }));
      await pong;
      expect(closedWith).toBeNull();
    } finally {
      vi.useRealTimers();
      ws.close();
    }
  });

  it("uploads each machine's daily usage, which the org rollup then shows", async () => {
    const origin = makeRepo({ "src/auth.ts": AUTH });
    cleanups.push(() => origin.cleanup());
    const c = await machine(origin.dir, "mac-c", "lisbon", {});
    const file = join(dataDir, "usage.jsonl");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(
      file,
      `${JSON.stringify({ model: "claude-sonnet-5-5", inputTokens: 2_000_000, outputTokens: 0 })}\n`,
    );
    c.engine.importUsage({ path: file, sessionId: "import-1" });
    expect(await c.sync.uploadUsage()).toBe(true);
    const month = new Date().toISOString().slice(0, 7);
    const usage = (await (await call("GET", `/v1/orgs/acme/usage?month=${month}&by=model`)).json()) as {
      rows: { key: string; costUsd: number; inputTokens: number }[];
    };
    expect(usage.rows).toEqual([
      expect.objectContaining({ key: "claude-sonnet-5-5", inputTokens: 2_000_000, costUsd: 6 }),
    ]);
    // Uploading again replaces this machine's rows rather than adding to them.
    expect(await c.sync.uploadUsage()).toBe(true);
    const again = (await (await call("GET", `/v1/orgs/acme/usage?month=${month}&by=agent`)).json()) as {
      total: { costUsd: number };
      rows: { key: string }[];
    };
    expect(again.total.costUsd).toBe(6);
    expect(again.rows.map((r) => r.key)).toEqual(["other"]);
  });

  it("audits the room's clashes, archives finished days, and keeps the chain verifiable after retention", async () => {
    const { appendAudit, appendAuditMany, auditDaily } = await import("@lanekeeper/cloud/audit");
    const { d1 } = await import("@lanekeeper/cloud/db");
    const { fileArchive } = await import("../src/main.ts");
    const { readdirSync, readFileSync } = await import("node:fs");
    const audit = async () =>
      (await (await call("GET", "/v1/orgs/acme/audit?limit=1000")).json()) as {
        events: { seq: number; type: string; data: Record<string, unknown> }[];
      };
    // The first test's machines opened (and the room recorded) the R2 clash.
    const before = await audit();
    expect(before.events.some((e) => e.type === "clash.open" && e.data.rule === "R2")).toBe(true);
    const verify = async () => (await call("GET", "/v1/orgs/acme/audit/verify")).json();
    expect(await verify()).toMatchObject({ ok: true, count: before.events.length });

    // A year on: every finished day is archived as JSONL, and events past the 90-day retention are removed. The
    // chain now starts at an anchor (the last removed event), so what remains still verifies.
    const archiveDir = join(dataDir, "audit-test");
    const later = new Date(Date.now() + 366 * 86_400_000);
    await auditDaily(d1(server.env.DB), fileArchive(archiveDir), later);
    const orgDir = readdirSync(archiveDir)[0]!;
    const days = readdirSync(join(archiveDir, orgDir));
    expect(days.length).toBeGreaterThanOrEqual(1);
    const archived = days.flatMap((d) =>
      readFileSync(join(archiveDir, orgDir, d), "utf8")
        .trim()
        .split("\n"),
    );
    expect(archived).toHaveLength(before.events.length);
    expect((await audit()).events).toEqual([]);
    const lastSeq = before.events.at(-1)!.seq;
    expect(await verify()).toEqual({ ok: true, count: 0, anchorSeq: lastSeq, lastSeq });
    const orgId = (orgDir as string) ?? "";
    await appendAudit(d1(server.env.DB), orgId, "budget.update", "system", { monthlyUsd: 5 });
    expect(await verify()).toEqual({ ok: true, count: 1, anchorSeq: lastSeq, lastSeq: lastSeq + 1 });
    // Several events in one batch (how the room records clashes) chain one after another.
    await appendAuditMany(d1(server.env.DB), orgId, [
      { type: "clash.open", actor: "system", data: { clashId: "c1" } },
      { type: "clash.resolve", actor: "system", data: { clashId: "c0" } },
      { type: "clash.resolve", actor: "system", data: { clashId: "c1" } },
    ]);
    expect(await verify()).toEqual({ ok: true, count: 4, anchorSeq: lastSeq, lastSeq: lastSeq + 4 });
  });

  it("hands each machine the organization's policy, which its engine then enforces", async () => {
    const res = await fetch(`${server.url}/v1/auth/dev-login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ githubId: 7001, login: "ana" }),
    });
    const ownerCookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
    const { csrf } = (await res.json()) as { csrf: string };
    const saved = await fetch(`${server.url}/v1/orgs/acme/policy`, {
      method: "PUT",
      headers: { Cookie: ownerCookie, "X-CSRF-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({
        yaml: "rules:\n  - id: no-env\n    match: { paths: ['**/.env'] }\n    effect: deny\n    message: Org says no.\n",
      }),
    });
    expect(saved.status).toBe(200);
    const origin = makeRepo({ "src/auth.ts": AUTH });
    cleanups.push(() => origin.cleanup());
    const d = await machine(origin.dir, "mac-d", "oslo", {});
    expect(await d.sync.refreshOrgPolicy()).toBe(true);
    const test = d.engine.policyTest({ cwd: d.lanePath, file: ".env" });
    expect(test.rules).toEqual([{ id: "no-env", from: "org" }]);
    expect(test.decisions).toEqual([{ ruleId: "no-env", effect: "deny", message: "Org says no." }]);
  });
});
