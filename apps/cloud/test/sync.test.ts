// The M10 gate: two machines, each a separate clone with its own engine, store and sync client, connected through
// the real Worker and RepoRoom Durable Object (workerd). They see each other's lanes and clashes in under 2 s,
// the room arbitrates exclusive claims, and a machine that was offline replays its outbox on reconnect.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { Engine, SyncClient } from "@lanekeeper/daemon";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeRepo } from "../../../e2e/fixtures/make-repo.ts";
import { api, type Cloud, startCloud } from "./harness.ts";

const AUTH = "export function login(user: string): boolean {\n  return user.length > 0;\n}\n";
let cloud: Cloud;
let token: string;
let repoId: string;
const cleanups: (() => unknown)[] = [];

beforeAll(async () => {
  cloud = await startCloud();
  const session = await cloud.signIn(3001, "ana");
  await session.call("POST", "/v1/orgs", { slug: "acme", name: "Acme" });
  token = (
    (await (await session.call("POST", "/v1/tokens", { name: "sync", scopes: ["sync", "read"] })).json()) as {
      token: string;
    }
  ).token;
  repoId = (
    (await (
      await api(cloud, token, "POST", "/v1/orgs/acme/repos", {
        repoKey: "ef".repeat(16),
        displayName: "acme/app",
      })
    ).json()) as { repo: { id: string } }
  ).repo.id;
}, 120_000);

afterAll(async () => {
  for (const c of cleanups.reverse()) await c();
  await cloud?.close();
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
    link: { apiUrl: cloud.url, org: "acme", repoId },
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

describe("team sync across two machines", () => {
  it("shares lanes and clashes, arbitrates claims, and replays work done offline", async () => {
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

    // Each machine sees the other's lane and the R2 clash, within 2 s of the second change being published.
    await a.engine.refresh();
    const t0 = performance.now();
    await b.engine.refresh();
    const r2 = (e: Engine) => e.status().clashes.find((c) => c.rule === "R2");
    await until("both machines see the clash", () => r2(a.engine) && r2(b.engine), 2000);
    expect(performance.now() - t0).toBeLessThan(2000);
    // Machine A's lanes: its main worktree and moscow.
    expect(
      b.engine
        .status()
        .remoteLanes.map((l) => l.label)
        .sort(),
    ).toEqual(["main (ana)", "moscow (ana)"]);
    expect(r2(b.engine)?.summary).toMatch(/moscow \(ana\)/);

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
  });
});
