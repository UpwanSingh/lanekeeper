// Replays hook payloads recorded from a real Claude Code 2.1.308 session against the built `lanekeeper`
// binary and a live daemon: decisions, latency (PLAN.md §29: p95 < 100 ms warm) and fail-open behaviour.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type FixtureRepo, makeRepo } from "../fixtures/make-repo.ts";
import { expectWithinBudget } from "../fixtures/timing.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const BIN = join(ROOT, "packages/cli/dist/bin.js");
const FIXTURES = join(ROOT, "e2e/fixtures/hooks/claude-code-2.1.308");
const EVENT_ARG: Record<string, string> = {
  SessionStart: "session-start",
  UserPromptSubmit: "user-prompt-submit",
  PreToolUse: "pre-tool-use",
  PostToolUse: "post-tool-use",
  Stop: "stop",
  SessionEnd: "session-end",
};
const AUTH =
  "export interface User {\n  id: string;\n}\n\nexport function login(user: User): boolean {\n  return user.id.length > 0;\n}\n";

let repo: FixtureRepo;
let berlin: ReturnType<FixtureRepo["addWorktree"]>;

/** The recorded payload with this run's paths, escaped as JSON strings (Windows paths contain backslashes). */
function payload(name: string): string {
  const json = (s: string) => JSON.stringify(s).slice(1, -1);
  return readFileSync(join(FIXTURES, `${name}.json`), "utf8")
    .replaceAll("{{WORKTREE}}", json(berlin.dir))
    .replaceAll("{{TRANSCRIPT}}", json(join(repo.dir, "..", "transcript.jsonl")));
}

function hook(name: string, opts: { deadlineMs?: number } = {}) {
  const event = (JSON.parse(payload(name)) as { hook_event_name: string }).hook_event_name;
  const t = performance.now();
  const r = spawnSync(process.execPath, [BIN, "hook", EVENT_ARG[event]!], {
    input: payload(name),
    encoding: "utf8",
    cwd: berlin.dir,
    timeout: 10_000,
    env: opts.deadlineMs
      ? { ...process.env, LANEKEEPER_HOOK_TIMEOUT_MS: String(opts.deadlineMs) }
      : process.env,
  });
  return { code: r.status, out: r.stdout, err: r.stderr, ms: performance.now() - t };
}

function lk(...args: string[]) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd: berlin.dir, encoding: "utf8", timeout: 60_000 });
}

beforeAll(() => {
  if (!existsSync(BIN) || process.env.LK_E2E_REBUILD)
    execFileSync("pnpm", ["--filter", "lanekeeper", "build"], { cwd: ROOT, stdio: "ignore" });
  repo = makeRepo({
    "src/auth.ts": AUTH,
    "src/app.ts":
      'import { login, type User } from "./auth";\n\nexport function main(u: User): boolean {\n  return login(u);\n}\n',
  });
  const moscow = repo.addWorktree("moscow");
  moscow.write({
    "src/auth.ts": AUTH.replace("login(user: User)", "login(user: User, opts: { remember: boolean })"),
  });
  berlin = repo.addWorktree("berlin");
  expect(lk("daemon", "start").status).toBe(0);
  // `daemon start` returns once the daemon answers; `status` waits for its first index. Hooks answer within their
  // deadline whatever the daemon knows, so without this a slow machine briefs the session before seeing moscow.
  expect(lk("status").status).toBe(0);
});

afterAll(() => {
  lk("daemon", "stop");
  repo.cleanup();
});

describe("recorded Claude Code hook payloads", () => {
  it("covers every event Lanekeeper hooks", () => {
    const names = readdirSync(FIXTURES).map((f) => f.replace(/\.json$/, ""));
    expect(names).toEqual(
      expect.arrayContaining([
        "session-start",
        "user-prompt-submit",
        "pre-tool-use-write",
        "post-tool-use-write",
        "stop",
        "session-end",
      ]),
    );
  });

  it("loads only the modules a hook needs (dist/hook.js starts on every agent tool call)", () => {
    const bundle = readFileSync(join(ROOT, "packages/cli/dist/hook.js"), "utf8");
    const imported = new Set([...bundle.matchAll(/(?:from ?|import\()"([^"]+)"/g)].map((m) => m[1]!));
    // node:crypto alone adds about 2 ms to every hook's start-up, and full zod, yaml or the engine far more.
    expect([...imported].map((s) => s.replace(/^node:/, "")).sort()).toEqual([
      "child_process",
      "fs",
      "fs/promises",
      "module",
      "net",
      "os",
      "path",
    ]);
  });

  // Decisions, not latency (the next test measures that): on a machine where Node itself starts in ~250 ms the
  // default deadline turns a warning into the designed silence.
  const slow = { deadlineMs: 2000 };
  it("briefs the session, warns on the clashing Write, reports it after, and ends cleanly", () => {
    const start = hook("session-start", slow);
    expect(start.code).toBe(0);
    expect(JSON.parse(start.out).hookSpecificOutput.additionalContext).toContain("moscow");
    expect(hook("user-prompt-submit", slow)).toMatchObject({ code: 0 });
    const pre = hook("pre-tool-use-write", slow);
    const preOut = JSON.parse(pre.out).hookSpecificOutput;
    expect(preOut.hookEventName).toBe("PreToolUse");
    expect(preOut.permissionDecision).toBeUndefined();
    expect(preOut.additionalContext).toMatch(/R2 SIGNATURE_BREAK/);
    expect(preOut.additionalContext).toContain("opts: { remember: boolean }");
    expect(hook("pre-tool-use-read", slow)).toMatchObject({ code: 0, out: "" });
    berlin.write({
      "src/report.ts": (JSON.parse(payload("pre-tool-use-write")) as { tool_input: { content: string } })
        .tool_input.content,
    });
    // The session already heard about this clash before the write, so it isn't repeated after it.
    expect(hook("post-tool-use-write", slow)).toMatchObject({ code: 0, out: "" });
    expect(hook("stop", slow)).toMatchObject({ code: 0, out: "" });
    expect(hook("session-end", slow)).toMatchObject({ code: 0, out: "" });
  });

  it("keeps the pre-edit hook under 100 ms at p95 with a warm daemon", () => {
    berlin.remove("src/report.ts");
    for (let i = 0; i < 3; i++) hook("pre-tool-use-write");
    const times = Array.from({ length: 30 }, () => hook("pre-tool-use-write").ms).sort((a, b) => a - b);
    const p95 = times[Math.floor(times.length * 0.95)]!;
    // Node's own start-up on this machine, printed so a slow runner's number can be read for what it is (on the
    // GitHub Windows runner it is several hundred ms). The budget itself is not relaxed anywhere.
    const bare = Array.from({ length: 10 }, () => {
      const t = performance.now();
      spawnSync(process.execPath, ["-e", "0"], { encoding: "utf8", timeout: 10_000 });
      return performance.now() - t;
    }).sort((a, b) => a - b)[9]!;
    console.log(
      `pre-tool-use p50 ${times[15]!.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms; bare node p95 ${bare.toFixed(1)} ms`,
    );
    expectWithinBudget("pre-tool-use hook p95 with a warm daemon", p95, 100);
  });

  it("fails open when the daemon is killed, then recovers", async () => {
    const pid = Number(readFileSync(join(repo.dir, ".git/lanekeeper/daemon.pid"), "utf8"));
    process.kill(pid, "SIGKILL");
    // The hook restarts the daemon in the background. Whether the fresh daemon answers within the 250 ms
    // deadline depends on the repository; either way the hook exits 0 quickly with nothing or a valid answer.
    const r = hook("pre-tool-use-write");
    expect(r.code).toBe(0);
    expect(r.ms).toBeLessThan(1000);
    if (r.out) expect(JSON.parse(r.out).hookSpecificOutput.hookEventName).toBe("PreToolUse");
    // The fresh daemon answers once its first index is done: about a second here, up to ~20 s on the Windows CI
    // runner (its first \`lk status\` takes 17 s, see packages/cli/vitest.config.ts). Poll for up to a minute.
    let out = "";
    for (const until = Date.now() + 60_000; !out && Date.now() < until; ) {
      out = hook("pre-tool-use-write").out;
      if (!out) await new Promise((r) => setTimeout(r, 100));
    }
    // When the fresh daemon never answers within the hooks' deadline, say whether it answers at all (lk status has
    // no hook deadline) and how long that takes, and what its log says (a start-up failure is only written there).
    const why = () => {
      const t = performance.now();
      const status = lk("status");
      const waited = Math.round(performance.now() - t);
      return `no answer within the hook deadline after the restart; lk status then took ${waited} ms (exit ${status.status}): ${status.stdout.slice(0, 300)}${status.stderr}\ndaemon log:\n${lk("daemon", "logs").stdout}`;
    };
    expect(out, out ? undefined : why()).toMatch(/R2 SIGNATURE_BREAK/);
  });

  it("says nothing and stays within its deadline when the daemon hangs", async () => {
    lk("daemon", "stop");
    const { daemonPaths } = await import("@lanekeeper/daemon");
    const { realpathSync } = await import("node:fs");
    const { socket } = daemonPaths(realpathSync.native(join(repo.dir, ".git")));
    // A separate process that accepts connections on the daemon socket and never answers.
    const hung = spawn(process.execPath, [
      "-e",
      `require("node:net").createServer(() => {}).listen(${JSON.stringify(socket)}, () => console.log("up"))`,
    ]);
    await new Promise<void>((resolve) => hung.stdout.once("data", () => resolve()));
    try {
      const r = hook("pre-tool-use-write");
      expect(r).toMatchObject({ code: 0, out: "" });
      expect(r.ms).toBeLessThan(600);
    } finally {
      hung.kill();
    }
  });

  it("does nothing when the CLI is not installed (the shell guard in hooks.json)", () => {
    const r = spawnSync("sh", ["-c", "lanekeeper-not-installed hook pre-tool-use 2>/dev/null || true"], {
      input: payload("pre-tool-use-write"),
      encoding: "utf8",
    });
    expect(r).toMatchObject({ status: 0, stdout: "" });
  });
});
