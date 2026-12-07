import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { type FixtureRepo, makeRepo } from "../../../e2e/fixtures/make-repo.ts";
import {
  callDaemon,
  DAEMON_ALREADY_RUNNING_EXIT,
  DaemonUnavailable,
  type RunningDaemon,
  startDaemon,
} from "../src/index.ts";
import { acquireLock, pidAlive } from "../src/server.ts";

const AUTH = "export function login(user: string): boolean {\n  return user.length > 0;\n}\n";
const APP = 'import { login } from "./auth";\n\nexport function main() {\n  return login("x");\n}\n';

let repos: FixtureRepo[] = [];
let daemons: RunningDaemon[] = [];
afterEach(async () => {
  for (const d of daemons) await d.close();
  for (const r of repos) r.cleanup();
  repos = [];
  daemons = [];
});

async function setup(opts: { idleMs?: number } = {}) {
  const repo = makeRepo({ "src/auth.ts": AUTH, "src/app.ts": APP });
  repos.push(repo);
  const moscow = repo.addWorktree("moscow");
  const berlin = repo.addWorktree("berlin");
  const daemon = await startDaemon({ repoRoot: repo.dir, debounceMs: 50, pollMs: 200, ...opts });
  daemons.push(daemon);
  await daemon.ready;
  return { repo, moscow, berlin, daemon };
}

async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("daemon over IPC", () => {
  it("answers JSON-RPC calls on a user-only socket", async () => {
    const { repo, daemon } = await setup();
    expect(await callDaemon(repo.dir, "ping", {})).toMatchObject({ pong: true, pid: process.pid });
    const status = (await callDaemon(repo.dir, "status", {})) as { lanes: { label: string }[] };
    expect(status.lanes.map((l) => l.label).sort()).toEqual(["berlin", "main", "moscow"]);
    if (process.platform !== "win32") expect(statSync(daemon.paths.socket).mode & 0o777).toBe(0o600);
    expect(readFileSync(daemon.paths.pidFile, "utf8").trim()).toBe(String(process.pid));
  });

  it("validates params and reports unknown methods as JSON-RPC errors", async () => {
    const { repo } = await setup();
    await expect(callDaemon(repo.dir, "claim", { cwd: repo.dir } as never)).rejects.toThrow(
      /invalid params/i,
    );
    await expect(callDaemon(repo.dir, "nope" as "ping", {})).rejects.toThrow(/method not found/i);
    await expect(
      callDaemon(repo.dir, "checkEdit", { cwd: "/elsewhere", edit: { file: "x", content: "" } }),
    ).rejects.toThrow(/not inside a worktree/);
  });

  it("notices edits through the watcher and updates clashes", async () => {
    const { repo, moscow, berlin } = await setup();
    berlin.write({
      "src/report.ts": 'import { login } from "./auth";\nexport const r = () => login("a");\n',
    });
    moscow.write({ "src/auth.ts": AUTH.replace("login(user: string)", "login(user: string, n: number)") });
    const clashes = await until(
      async () => (await callDaemon(repo.dir, "clashes", {})).clashes,
      (c) => c.some((x) => x.rule === "R2"),
    );
    expect(clashes.map((c) => c.rule)).toContain("R2");
  });

  it("checks a pending edit fast enough for hooks", async () => {
    const { repo, moscow, berlin } = await setup();
    moscow.write({ "src/auth.ts": AUTH.replace("login(user: string)", "login(user: string, n: number)") });
    await callDaemon(repo.dir, "recordEdit", { cwd: moscow.dir });
    const params = {
      cwd: berlin.dir,
      edit: {
        file: `${berlin.dir}/src/app.ts`,
        edits: [{ oldString: 'login("x")', newString: 'login("x") && login("y")' }],
      },
    };
    await callDaemon(repo.dir, "checkEdit", params);
    const times: number[] = [];
    let result: { introduced: { rule: string }[] } | undefined;
    // 60 calls, so the 95th percentile is a real one (with 20, index 19 was the slowest call, not p95).
    for (let i = 0; i < 60; i++) {
      const t = performance.now();
      result = (await callDaemon(repo.dir, "checkEdit", params)) as { introduced: { rule: string }[] };
      times.push(performance.now() - t);
    }
    expect(result?.introduced.map((c) => c.rule)).toEqual(["R2"]);
    times.sort((a, b) => a - b);
    expect(times[Math.floor(times.length * 0.95)]).toBeLessThan(100);
  });

  it("refuses to start a second daemon for the same repository", async () => {
    const { repo } = await setup();
    await expect(startDaemon({ repoRoot: repo.dir })).rejects.toThrow(/already running/);
  });

  it("shuts down after the idle timeout and cleans up its files", async () => {
    const { daemon } = await setup({ idleMs: 300 });
    await daemon.closed;
    expect(existsSync(daemon.paths.pidFile)).toBe(false);
    if (process.platform !== "win32") expect(existsSync(daemon.paths.socket)).toBe(false);
  });

  it("fails fast when no daemon is running and none may be started", async () => {
    const repo = makeRepo({ "a.ts": "export const a = 1;\n" });
    repos.push(repo);
    const t = performance.now();
    await expect(callDaemon(repo.dir, "ping", {}, { timeoutMs: 250 })).rejects.toBeInstanceOf(
      DaemonUnavailable,
    );
    expect(performance.now() - t).toBeLessThan(250);
  });

  it("starts a daemon on demand through the spawn callback", async () => {
    const repo = makeRepo({ "a.ts": "export const a = 1;\n" });
    repos.push(repo);
    let spawned = 0;
    const result = await callDaemon(
      repo.dir,
      "ping",
      {},
      {
        timeoutMs: 5000,
        spawn: (root) => {
          spawned++;
          void startDaemon({ repoRoot: root }).then((d) => daemons.push(d));
          return undefined;
        },
      },
    );
    expect(spawned).toBe(1);
    expect(result).toMatchObject({ pong: true });
  });
});

describe("review regressions", () => {
  it("lets exactly one of two concurrent starts win", async () => {
    const repo = makeRepo({ "a.ts": "export const a = 1;\n" });
    repos.push(repo);
    const results = await Promise.allSettled([
      startDaemon({ repoRoot: repo.dir }),
      startDaemon({ repoRoot: repo.dir }),
    ]);
    const won = results.filter((r): r is PromiseFulfilledResult<RunningDaemon> => r.status === "fulfilled");
    for (const w of won) daemons.push(w.value);
    expect(won).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({
      reason: expect.objectContaining({ message: expect.stringMatching(/already running/) }),
    });
    expect(await callDaemon(repo.dir, "ping", {})).toMatchObject({ pong: true });
  });

  it("shuts down even while a client holds a connection open", async () => {
    const { daemon } = await setup();
    const { connect } = await import("node:net");
    const idle = connect(daemon.paths.socket);
    await new Promise((r) => idle.once("connect", r));
    const done = daemon.close().then(() => "closed");
    const timeout = new Promise((r) => setTimeout(() => r("hung"), 3000));
    expect(await Promise.race([done, timeout])).toBe("closed");
    idle.destroy();
  });

  it("keeps waiting when the daemon it started finds another one already starting (two commands at once)", async () => {
    // Two commands start a daemon at the same moment: the second process exits at once because the first holds the
    // lock. Its caller must wait for the first to answer, not report a failed start (seen on the Windows runner).
    const repo = makeRepo({ "a.ts": "export const a = 1;\n" });
    repos.push(repo);
    const { spawn } = await import("node:child_process");
    const result = await callDaemon(
      repo.dir,
      "ping",
      {},
      {
        timeoutMs: 10_000,
        spawn: (root) => {
          setTimeout(() => void startDaemon({ repoRoot: root }).then((d) => daemons.push(d)), 300);
          return spawn(process.execPath, ["-e", `process.exit(${DAEMON_ALREADY_RUNNING_EXIT})`]);
        },
      },
    );
    expect(result).toMatchObject({ pong: true });
  });

  it("reports a daemon that dies during start-up instead of waiting for the deadline", async () => {
    const repo = makeRepo({ "a.ts": "export const a = 1;\n" });
    repos.push(repo);
    const { spawn } = await import("node:child_process");
    const t = performance.now();
    await expect(
      callDaemon(
        repo.dir,
        "ping",
        {},
        { timeoutMs: 20_000, spawn: () => spawn(process.execPath, ["-e", "process.exit(3)"]) },
      ),
    ).rejects.toThrow(/exited/);
    expect(performance.now() - t).toBeLessThan(5000);
  });
});

describe("start-up lock", () => {
  const errno = (code: string) => Object.assign(new Error(code), { code });
  const fakeFs = (opens: (() => number)[]) => {
    let calls = 0;
    return {
      calls: () => calls,
      fs: {
        openSync: () => opens[Math.min(calls++, opens.length - 1)]!(),
        writeFileSync: () => {},
        closeSync: () => {},
        readFileSync: () => "",
        rmSync: () => {},
      },
    };
  };

  it("retries while Windows still holds the previous daemon's deleted lock file (EPERM, EACCES, EBUSY)", () => {
    const f = fakeFs([
      () => {
        throw errno("EPERM");
      },
      () => {
        throw errno("EBUSY");
      },
      () => 3,
    ]);
    acquireLock("/x/daemon.lock", "/repo", f.fs, 2000);
    expect(f.calls()).toBe(3);
  });

  it("gives up on a transient error after its wait, and at once on any other error", () => {
    const busy = fakeFs([
      () => {
        throw errno("EPERM");
      },
    ]);
    expect(() => acquireLock("/x/daemon.lock", "/repo", busy.fs, 0)).toThrow(/EPERM/);
    const full = fakeFs([
      () => {
        throw errno("ENOSPC");
      },
    ]);
    expect(() => acquireLock("/x/daemon.lock", "/repo", full.fs, 2000)).toThrow(/ENOSPC/);
    expect(full.calls()).toBe(1);
  });
});

describe("socket location", () => {
  it("falls back to a private per-user directory for long paths", async () => {
    const { daemonPaths } = await import("../src/paths.ts");
    const { statSync } = await import("node:fs");
    const p = daemonPaths(`/very/long/${"x".repeat(120)}/.git`);
    if (process.platform === "win32") return;
    expect(p.socket.length).toBeLessThan(104);
    const dir = p.socket.slice(0, p.socket.lastIndexOf("/"));
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(dir).uid).toBe(process.getuid?.());
  });

  it("is found by a caller whose environment picks another socket directory", async () => {
    if (process.platform === "win32") return;
    const { mkdirSync, mkdtempSync, realpathSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const saved = { TMPDIR: process.env.TMPDIR, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR };
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "lk-env-")));
    // Deep enough that the socket can't sit in .git/lanekeeper, so its directory comes from the environment.
    const deep = join(base, "d".repeat(90));
    mkdirSync(deep, { recursive: true });
    // Short directories for the sockets themselves (a deep one would hit the same length limit).
    const daemonTmp = realpathSync.native(mkdtempSync("/tmp/lk-a-"));
    const callerTmp = realpathSync.native(mkdtempSync("/tmp/lk-b-"));
    try {
      delete process.env.XDG_RUNTIME_DIR;
      process.env.TMPDIR = deep;
      const repo = makeRepo({ "a.ts": "export const a = 1;\n" });
      process.env.TMPDIR = daemonTmp;
      const daemon = await startDaemon({ repoRoot: repo.dir });
      daemons.push(daemon);
      expect(daemon.paths.socket.startsWith(daemonTmp)).toBe(true);
      // e.g. an MCP client that launched the server (and so the daemon) with a minimal environment
      process.env.TMPDIR = callerTmp;
      expect(await callDaemon(repo.dir, "ping", {}, { timeoutMs: 1000 })).toMatchObject({ pong: true });
      await daemon.close();
      expect(existsSync(daemon.paths.endpointFile)).toBe(false);
      repo.cleanup();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      for (const d of [base, daemonTmp, callerTmp]) rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("pidAlive", () => {
  it("tells a running process from one that has exited", () => {
    expect(pidAlive(process.pid)).toBe(true);
    const gone = spawnSync(process.execPath, ["-e", "0"]).pid!;
    expect(pidAlive(gone)).toBe(false);
  });

  // A container without an init process never reaps an orphan, so a killed daemon stays a zombie; its stale lock
  // must not block the next daemon. Only Linux shows the state (in /proc).
  it.runIf(process.platform === "linux")("treats a zombie as dead", async () => {
    // The shell starts a child that exits at once, then becomes `sleep`, which never waits for it: a zombie.
    const sh = spawn("sh", ["-c", "sleep 0 & echo $!; exec sleep 5"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    const zombie = Number(
      await new Promise<string>((resolve) => sh.stdout.once("data", (d) => resolve(String(d)))),
    );
    await new Promise((r) => setTimeout(r, 300));
    expect(readFileSync(`/proc/${zombie}/stat`, "utf8")).toMatch(/\) Z /);
    expect(pidAlive(zombie)).toBe(false);
    sh.kill();
  });
});
