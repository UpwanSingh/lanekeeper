// The CLI against the local cloud: `lk login` (device flow, confirmed as a browser would), `lk sync on`, and a
// daemon that starts syncing by itself.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeRepo } from "../../../e2e/fixtures/make-repo.ts";
import { type Cloud, type Session, startCloud } from "./harness.ts";

const BIN = join(import.meta.dirname, "../../../packages/cli/src/bin.ts");
let cloud: Cloud;
let session: Session;
let home: string;
const cleanups: (() => unknown)[] = [];

beforeAll(async () => {
  cloud = await startCloud();
  session = await cloud.signIn(4001, "dee");
  await session.call("POST", "/v1/orgs", { slug: "acme", name: "Acme" });
  home = realpathSync.native(mkdtempSync(join(tmpdir(), "lk-home-")));
}, 120_000);
afterAll(async () => {
  for (const c of cleanups.reverse()) await c();
  rmSync(home, { recursive: true, force: true });
  await cloud?.close();
});

const env = () => ({ ...process.env, LANEKEEPER_HOME: home, LANEKEEPER_API_URL: cloud.url, NO_COLOR: "1" });
const lk = (cwd: string, ...args: string[]) =>
  execFileSync(process.execPath, [BIN, ...args], { cwd, env: env(), encoding: "utf8", stdio: "pipe" });

describe("lk login and lk sync", () => {
  it("signs in with the device flow, links the repository, and the daemon syncs", async () => {
    const login: ChildProcess = spawn(process.execPath, [BIN, "login"], {
      env: env(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    login.stdout?.on("data", (d: Buffer) => (out += d.toString()));
    const code = await new Promise<string>((resolve) => {
      const t = setInterval(() => {
        const m = /code ([A-Z2-9]{4}-[A-Z2-9]{4})/.exec(out);
        if (m) {
          clearInterval(t);
          resolve(m[1]!);
        }
      }, 50);
    });
    expect((await session.call("POST", "/v1/auth/device/approve", { userCode: code })).status).toBe(200);
    const exit = await new Promise<number | null>((resolve) => login.on("close", resolve));
    expect(exit, out).toBe(0);
    expect(out).toContain("Signed in");
    const creds = join(home, "credentials.json");
    if (process.platform !== "win32") expect(statSync(creds).mode & 0o777).toBe(0o600);
    expect(readFileSync(creds, "utf8")).toMatch(/lk_live_/);
    expect(lk(home, "whoami")).toMatch(/^dee on /);

    const repo = makeRepo({ "src/a.ts": "export const a = 1;\n", ".lanekeeper/config.yml": "mode: warn\n" });
    cleanups.push(() => {
      try {
        lk(repo.dir, "daemon", "stop");
      } catch {
        // already stopped
      }
      repo.cleanup();
    });
    repo.git("remote", "add", "origin", "git@github.com:acme/app.git");
    expect(lk(repo.dir, "sync", "on", "--org", "acme")).toMatch(/Linked acme\/app to acme/);
    expect(readFileSync(join(repo.dir, ".lanekeeper/config.yml"), "utf8")).toMatch(
      /sync:\n {2}enabled: true/,
    );
    lk(repo.dir, "status");
    let status = "";
    for (let i = 0; i < 100 && !status.startsWith("online"); i++) {
      status = lk(repo.dir, "sync", "status");
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(status).toMatch(/^online: Syncing with acme/);
    const repos = (await (await session.call("GET", "/v1/orgs/acme/repos")).json()) as {
      repos: { display_name: string }[];
    };
    expect(repos.repos.map((r) => r.display_name)).toEqual(["acme/app"]);

    // Hashed sync: a team key, the setting turned on, and the daemon syncs again with names hashed.
    expect(lk(repo.dir, "sync", "key")).toMatch(
      /Created .lanekeeper\/sync.key[\s\S]*Turned on sync.hashedSymbols/,
    );
    expect(readFileSync(join(repo.dir, ".lanekeeper/sync.key"), "utf8")).toMatch(/^[0-9a-f]{64}\n$/);
    expect(readFileSync(join(repo.dir, ".lanekeeper/config.yml"), "utf8")).toMatch(
      /sync:\n {2}hashedSymbols: true\n {2}enabled: true/,
    );
    expect(lk(repo.dir, "sync", "key")).toBe(
      "This repository already has a sync key (.lanekeeper/sync.key).\n",
    );
    lk(repo.dir, "status");
    status = "";
    for (let i = 0; i < 100 && !status.startsWith("online"); i++) {
      status = lk(repo.dir, "sync", "status");
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(status).toMatch(/^online: Syncing with acme, names and paths hashed/);

    // A branch from before hashing doesn't switch this clone back to plain names; lk sync plain does.
    const config = join(repo.dir, ".lanekeeper/config.yml");
    writeFileSync(config, "mode: warn\nsync:\n  enabled: true\n");
    lk(repo.dir, "daemon", "stop");
    lk(repo.dir, "status");
    expect(lk(repo.dir, "sync", "status")).toMatch(/^off: This clone syncs hashed names[\s\S]*lk sync plain/);
    expect(lk(repo.dir, "sync", "plain")).toMatch(/may sync plain names again/);
    lk(repo.dir, "status");
    status = "";
    for (let i = 0; i < 100 && !status.startsWith("online"); i++) {
      status = lk(repo.dir, "sync", "status");
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(status).toMatch(/^online: Syncing with acme\.$/m);
  }, 60_000);
});
