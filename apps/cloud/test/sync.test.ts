// The M10 gate: two machines, each a separate clone with its own engine, store and sync client, connected through
// the real Worker and RepoRoom Durable Object (workerd). They see each other's lanes and clashes in under 2 s,
// the room arbitrates exclusive claims, and a machine that was offline replays its outbox on reconnect. In
// hashed-metadata mode the room sees only hashes, machines still read each other's clashes in plain names, and a
// machine with another key is kept apart and reported.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { Engine, SyncClient } from "@lanekeeper/daemon";
import { createHasher, type Hasher, type ServerMessage } from "@lanekeeper/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeRepo } from "../../../e2e/fixtures/make-repo.ts";
import { api, type Cloud, startCloud } from "./harness.ts";

const AUTH = "export function login(user: string): boolean {\n  return user.length > 0;\n}\n";
let cloud: Cloud;
let token: string;
let repoId: string;
let hashedRepoId: string;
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
  hashedRepoId = (
    (await (
      await api(cloud, token, "POST", "/v1/orgs/acme/repos", {
        repoKey: "fe".repeat(16),
        displayName: "acme/secret",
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
async function machine(
  origin: string,
  machineId: string,
  laneName: string,
  files: Record<string, string>,
  hashed?: { repoId: string; hasher: Hasher },
) {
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
  if (hashed) engine.setHashing(hashed.hasher);
  const sync = new SyncClient({
    link: { apiUrl: cloud.url, org: "acme", repoId: hashed?.repoId ?? repoId },
    token,
    machineId,
    clientVersion: "0.1.0",
    engine,
    store: engine.store,
    log: () => {},
    shareIntents: false,
    backoff: { minMs: 50, maxMs: 200 },
    ...(hashed ? { hasher: hashed.hasher } : {}),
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

  it("syncs hashed names in hashed mode: the room sees hashes, machines read plain clashes, other keys stay apart", async () => {
    const key = "0f".repeat(32);
    const origin = makeRepo({ "src/auth.ts": AUTH });
    cleanups.push(() => origin.cleanup());
    const hashed = () => ({ repoId: hashedRepoId, hasher: createHasher(key) });
    const a = await machine(
      origin.dir,
      "mac-ha",
      "moscow",
      { "src/auth.ts": AUTH.replace("login(user: string)", "login(user: string, remember: boolean)") },
      hashed(),
    );
    const b = await machine(
      origin.dir,
      "mac-hb",
      "berlin",
      { "src/report.ts": 'import { login } from "./auth";\nexport const r = () => login("x");\n' },
      hashed(),
    );
    a.sync.start();
    b.sync.start();
    await until("both online", () => a.sync.state === "online" && b.sync.state === "online");
    await a.engine.refresh();
    await b.engine.refresh();
    const r2 = (e: Engine) => e.status().clashes.find((c) => c.rule === "R2");
    await until("both machines see the clash", () => r2(a.engine) && r2(b.engine), 2000);
    // Each machine reads the clash in names it knows: both mention login in src/auth.ts.
    expect(r2(a.engine)?.summary).toContain("login");
    expect(r2(b.engine)?.summary).toContain("login");
    expect(JSON.stringify(r2(b.engine))).toContain("src/auth.ts");

    // Claims leave hashed too (target and intent), and the room still arbitrates them: B reads the conflict in
    // plain names. A glob with a wildcard inside a name can't be hashed, so it stays on A's machine.
    const mine = await a.engine.claim({
      cwd: a.lanePath,
      target: { type: "path", glob: "src/**" },
      intent: "sessions rework",
      mode: "exclusive",
    });
    expect(mine.ok).toBe(true);
    const local = await a.engine.claim({
      cwd: a.lanePath,
      target: { type: "path", glob: "src/au*th.ts" },
      intent: "private plan",
      mode: "soft",
    });
    expect(local.ok).toBe(true);
    const theirs = await b.engine.claim({
      cwd: b.lanePath,
      target: { type: "symbol", symbolId: "ts:src/auth.ts#login" },
      intent: "also",
      mode: "exclusive",
    });
    // (A's lane name is hashed, and B doesn't know it, so the conflict names the lane by its hash. The room refuses
    // with the bare hash; if A's claim has already reached B, B refuses it itself, and other machines' lanes carry
    // their owner's login there. Either way the plain name never appears.)
    expect(theirs).toMatchObject({
      ok: false,
      conflict: { laneLabel: expect.stringMatching(/^~[0-9a-f]{16}( \(ana\))?$/) },
    });

    // What the room holds: hashes, never the names, paths, intents or lane names.
    const ws = new WebSocket(`${cloud.url.replace(/^http/, "ws")}/v1/repos/${hashedRepoId}/room`, {
      headers: { Authorization: `Bearer ${token}` },
    } as never);
    const state = await new Promise<string>((resolve, reject) => {
      ws.addEventListener("open", () => ws.send(JSON.stringify({ id: "watch-1", type: "watch" })));
      ws.addEventListener("message", (e) => {
        const m = JSON.parse(String(e.data)) as ServerMessage;
        if (m.type === "room_state") resolve(JSON.stringify(m.state));
      });
      ws.addEventListener("error", () => reject(new Error("websocket failed")));
    });
    ws.close();
    expect(state).toMatch(/"rule":"R2"/);
    expect(state).toMatch(/~[0-9a-f]{16}/);
    // (The signed-in owner is `{"login":"ana"}`; that key is the only "login" the room may hold.)
    expect(state.replaceAll('"login":"ana"', "")).not.toMatch(
      /login|auth|report|remember|moscow|berlin|sessions|private plan|src/,
    );
    expect(JSON.parse(state).claims).toHaveLength(1);
    // Done with claims: release them (and let the room hear it) so they don't add R5s below.
    a.engine.release({ cwd: a.lanePath, all: true });
    await until("A's release reached the room", () => a.engine.store.peekOutbox(10).length === 0);

    // A machine that hasn't touched login is warned before its first call to it: the pending edit's names are
    // learned before other machines' hashed change sets are read back.
    const d = await machine(origin.dir, "mac-hd", "paris", {}, hashed());
    d.sync.start();
    await until("D sees A's lane", () => d.engine.status().remoteLanes.some((l) => l.changedFiles === 1));
    const warned = await d.engine.checkEdit({
      cwd: d.lanePath,
      edit: {
        file: "src/p.ts",
        content: 'import { login } from "./auth";\nexport const p = () => login("z");\n',
      },
    });
    expect(warned.introduced.map((x) => x.rule)).toEqual(["R2"]);
    expect(warned.introduced[0]?.summary).toContain("login");

    // A machine hashing with another key can't be compared: it isn't turned away and turns nobody away, its lanes
    // are left out on both sides, and each side says so.
    const c = await machine(
      origin.dir,
      "mac-hc",
      "rome",
      { "src/report2.ts": 'import { login } from "./auth";\nexport const r = () => login("x");\n' },
      { repoId: hashedRepoId, hasher: createHasher("1e".repeat(32)) },
    );
    c.sync.start();
    await until("C is online", () => c.sync.state === "online");
    await c.engine.refresh();
    await until("A notices C's lanes", () => a.sync.otherKeyLanes > 0);
    await until("C notices the others", () => c.sync.otherKeyLanes > 0);
    expect(c.engine.status().remoteLanes).toEqual([]);
    expect(c.engine.status().clashes.filter((x) => x.rule === "R2")).toEqual([]);
    expect(
      a.engine.status().remoteLanes.some((l) => l.label.includes("rome") || l.id.includes("mac-hc")),
    ).toBe(false);
    expect(a.sync.state).toBe("online");
  });
});
