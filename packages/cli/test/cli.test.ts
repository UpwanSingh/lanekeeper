import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readLink, writeLink } from "@lanekeeper/daemon";
import { afterEach, describe, expect, it } from "vitest";
import { mockServer } from "../../../apps/cloud/test/mock-server.ts";
import { type FixtureRepo, makeRepo } from "../../../e2e/fixtures/make-repo.ts";
import pkg from "../package.json" with { type: "json" };
import { sendTelemetry, telemetryEvent, telemetryUrl } from "../src/telemetry.ts";

const BIN = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
const AUTH = "export function login(user: string): boolean {\n  return user.length > 0;\n}\n";
const APP = 'import { login } from "./auth";\n\nexport function main() {\n  return login("x");\n}\n';

let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) {
    lk(r.dir, "daemon", "stop");
    r.cleanup();
  }
  repos = [];
});

/** The CLI's global state (machine id, settings, credentials) for these tests, never the user's ~/.lanekeeper. */
const HOME = mkdtempSync(join(tmpdir(), "lk-cli-home-"));

function lk(cwd: string, ...args: string[]) {
  return lkWithin(60_000, cwd, ...args);
}

/** `lk` with its own time limit; `code` is null when the limit killed it. */
function lkWithin(timeout: number, cwd: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1", LANEKEEPER_HOME: HOME },
    timeout,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function fixture() {
  const repo = makeRepo({ "src/auth.ts": AUTH, "src/app.ts": APP });
  repos.push(repo);
  const moscow = repo.addWorktree("moscow");
  const berlin = repo.addWorktree("berlin");
  moscow.write({
    "src/auth.ts": AUTH.replace("login(user: string)", "login(user: string, opts: { remember: boolean })"),
  });
  berlin.write({
    "src/report.ts": 'import { login } from "./auth";\n\nexport const report = () => login("a");\n',
  });
  return { repo, moscow, berlin };
}

function pidOf(repo: FixtureRepo): number {
  return Number(readFileSync(join(repo.dir, ".git", "lanekeeper", "daemon.pid"), "utf8").trim());
}

describe("lk triage", () => {
  it("shows the lane's blast radius in the shared wording, and the full report as JSON", () => {
    const { repo, moscow } = fixture();
    // moscow changes login()'s signature; main's src/app.ts still calls it the old way, and berlin adds a call.
    const out = lk(moscow.dir, "triage").out;
    expect(out).toMatch(/^Blast radius: needs a human {2}Review this one before it lands\./);
    expect(out).toContain("Breaks an API that other code still uses: ts:src/auth.ts#login");
    // A reason with a detail drops its own full stop before the colon.
    expect(out).not.toMatch(/\.: /);
    expect(out).toMatch(/main: src\/app\.ts:\d+/);
    expect(out).toMatch(/berlin: src\/report\.ts:3/);
    const json = JSON.parse(lk(moscow.dir, "triage", "--json").out) as {
      tier: string;
      subject: { kind: string };
    };
    expect(json).toMatchObject({ tier: "needs_human", subject: { kind: "lane" } });
    expect(lk(repo.dir, "triage").out).toMatch(/^Blast radius: contained/);
  });
});

describe("lk repair", () => {
  it("prints the brief for the lane that has to adapt, and confirms the fix with --check", () => {
    const { moscow, berlin } = fixture();
    expect(lk(moscow.dir, "repair").out.trim()).toBe("Nothing to repair: no clash breaks this lane's uses.");
    const out = lk(berlin.dir, "repair").out;
    expect(out).toContain("<facts>");
    expect(out).toContain("- src/report.ts:3 (a call with 1 argument; it now takes 2)");
    const clashId = /lk repair --check (\w+)/.exec(out)?.[1] ?? "";
    expect(clashId).not.toBe("");
    const json = JSON.parse(lk(berlin.dir, "repair", "--json").out) as { briefs: { clashId: string }[] };
    expect(json.briefs.map((b) => b.clashId)).toEqual([clashId]);
    // Not fixed yet: exit 1 and the shared sentence.
    const before = lk(berlin.dir, "repair", clashId, "--check");
    expect(before.code).toBe(1);
    expect(before.out).toMatch(/^Not fixed: the agent didn't change anything\./);
    berlin.write({
      "src/report.ts":
        'import { login } from "./auth";\n\nexport const report = () => login("a", { remember: false });\n',
    });
    const after = lk(berlin.dir, "repair", clashId, "--check", "--json");
    expect(after.code).toBe(0);
    expect(JSON.parse(after.out)).toEqual({ clashId, outcome: "resolved" });
    expect(lk(berlin.dir, "repair", "--check").code).toBe(2);
  });
});

describe("lk plan", () => {
  it("plans tasks into waves from what they name, and claims a task's targets from inside its lane", () => {
    const { repo, berlin } = fixture();
    const tasks = join(repo.dir, "tasks.md");
    writeFileSync(
      tasks,
      "# Sprint\n\n- Add remember-me to `login` in `src/auth.ts`\n- A weekly report that calls `login` for each user\n- Fix the typo in the docs\n",
    );
    const raw = lk(repo.dir, "plan", tasks, "--json");
    const plan = JSON.parse(raw.out) as {
      tasks: { id: string; claims: { target: { type: string } }[] }[];
      waves: string[][];
      unknown: string[];
      overlaps: { severity: string }[];
    };
    // Both change login: they never share a wave. The typo task names nothing, so it runs last, on its own.
    expect(plan.overlaps.map((o) => o.severity)).toContain("high");
    expect(plan.waves.length).toBeGreaterThanOrEqual(3);
    expect(plan.unknown).toHaveLength(1);
    expect(plan.waves.at(-1)).toEqual(plan.unknown);
    const text = lk(repo.dir, "plan", tasks).out;
    expect(text).toMatch(/^Wave 1/);
    expect(text).toMatch(/waits for/);
    const first = plan.tasks[0]!;
    const claimed = lk(berlin.dir, "plan", tasks, "--claim", first.id);
    expect(claimed.code).toBe(0);
    expect(claimed.out).toContain(`for ${first.id}.`);
    const status = JSON.parse(lk(berlin.dir, "status", "--json").out) as {
      claims: { intent: string; target: { type: string; symbolId?: string } }[];
    };
    expect(status.claims.map((c) => c.target.symbolId)).toContain("ts:src/auth.ts#login");
    expect(lk(repo.dir, "plan", tasks, "--claim", "no-such-task").code).toBe(2);
    expect(lk(repo.dir, "plan", join(repo.dir, "missing.md")).code).toBe(2);
  });
});

describe("lk on a three-worktree repository", () => {
  it("shows lanes and the signature-break clash, auto-starting the daemon", async () => {
    const { repo, berlin } = fixture();
    expect(existsSync(join(repo.dir, ".git", "lanekeeper", "daemon.pid"))).toBe(false);
    const status = lk(berlin.dir, "status");
    // A daemon that fails to start writes the reason only to its log.
    expect(status.code, `${status.err}\ndaemon log:\n${lk(berlin.dir, "daemon", "logs").out}`).toBe(0);
    expect(status.out).toMatch(/moscow/);
    expect(status.out).toMatch(/berlin/);
    expect(status.out).toMatch(/HIGH\s+R2 SIGNATURE_BREAK/);
    expect(status.out).toContain("login");
    expect(existsSync(join(repo.dir, ".git", "lanekeeper", "daemon.pid"))).toBe(true);

    const json = JSON.parse(lk(berlin.dir, "status", "--json").out) as {
      lanes: unknown[];
      clashes: { rule: string }[];
    };
    expect(json.lanes).toHaveLength(3);
    expect(json.clashes.map((c) => c.rule)).toContain("R2");
  });

  it("exits 1 from lk check when there are high clashes and 0 when there are none", () => {
    const { repo, berlin } = fixture();
    expect(lk(berlin.dir, "check").code).toBe(1);
    const clean = makeRepo({ "a.ts": "export const a = 1;\n" });
    repos.push(clean);
    expect(lk(clean.dir, "check").code).toBe(0);
    expect(lk(repo.dir, "check", "README-not-there").code).toBe(0);
  });

  it("explains, acknowledges and plans", () => {
    const { berlin } = fixture();
    const clashes = JSON.parse(lk(berlin.dir, "clashes", "--json").out) as { id: string; rule: string }[];
    const id = clashes.find((c) => c.rule === "R2")!.id;
    const explain = lk(berlin.dir, "explain", id.slice(0, 6));
    expect(explain.code).toBe(0);
    expect(explain.out).toMatch(/Suggestion/);
    expect(lk(berlin.dir, "plan").out).toMatch(/1\.\s+moscow[\s\S]*2\.\s+berlin/);
    expect(lk(berlin.dir, "ack", id.slice(0, 6)).code).toBe(0);
    expect(JSON.parse(lk(berlin.dir, "clashes", "--json").out)).toEqual([]);
    expect(lk(berlin.dir, "ack", "zzzz").code).toBe(2);
  });

  it("claims and releases code for the current lane", () => {
    const { moscow, berlin } = fixture();
    const claim = lk(moscow.dir, "claim", "src/auth*", "-m", "rework login", "--exclusive", "--ttl", "20m");
    expect(claim.code).toBe(0);
    expect(claim.out).toMatch(/Claimed src\/auth\*/);
    const conflict = lk(berlin.dir, "claim", "src/auth.ts#login", "-m", "also login", "--exclusive");
    expect(conflict.code).toBe(1);
    expect(conflict.out + conflict.err).toMatch(/moscow/);
    expect(lk(moscow.dir, "status").out).toMatch(/CLAIMS[\s\S]*src\/auth\*[\s\S]*rework login/);
    expect(lk(moscow.dir, "release", "--all").out).toMatch(/Released 1/);
  });

  it("stops and restarts the daemon, and recovers after it is killed", () => {
    const { repo, berlin } = fixture();
    expect(lk(berlin.dir, "daemon", "start").code).toBe(0);
    const pid = pidOf(repo);
    expect(lk(berlin.dir, "daemon", "status").out).toMatch(new RegExp(`running.*pid ${pid}`));
    process.kill(pid, "SIGKILL");
    // The next command starts a fresh daemon and still answers. It may wait as long as the CLI waits for any daemon
    // call (120 s): a fresh daemon's first index takes ~20 s on an idle Windows runner, longer under the full suite.
    const t = performance.now();
    const status = lkWithin(125_000, berlin.dir, "status");
    const why = () =>
      `lk status after the kill: exit ${status.code} after ${Math.round(performance.now() - t)} ms\n${status.err}\ndaemon log:\n${lk(berlin.dir, "daemon", "logs").out}`;
    expect(status.code, status.code === 0 ? undefined : why()).toBe(0);
    expect(status.out).toMatch(/R2 SIGNATURE_BREAK/);
    expect(pidOf(repo)).not.toBe(pid);
    expect(lk(berlin.dir, "daemon", "stop").code).toBe(0);
    expect(lk(berlin.dir, "daemon", "status").out).toMatch(/not running/);
    expect(lk(berlin.dir, "daemon", "logs").out).toMatch(/daemon started/);
  });

  it("prints doctor checks, help, version, team sign-in errors and an empty usage report", () => {
    const { berlin } = fixture();
    const doctor = lk(berlin.dir, "doctor");
    expect(doctor.out).toMatch(/git ≥ 2\.38/);
    expect(doctor.out).toMatch(/daemon/);
    expect(lk(berlin.dir, "--help").out).toMatch(/lk status/);
    expect(lk(berlin.dir, "--version").out.trim()).toBe(pkg.version);
    const whoami = lk(berlin.dir, "whoami", "--server", "http://127.0.0.1:9");
    expect(whoami.code).toBe(2);
    expect(whoami.err).toMatch(/Not signed in to http:\/\/127\.0\.0\.1:9/);
    expect(lk(berlin.dir, "usage").out).toMatch(/No agent usage recorded yet/);
    writeFileSync(
      join(berlin.dir, "usage.jsonl"),
      `${JSON.stringify({ model: "claude-sonnet-5-5", inputTokens: 1_000_000, outputTokens: 0 })}\n`,
    );
    expect(lk(berlin.dir, "usage", "import", "usage.jsonl").out).toMatch(
      /Imported usage for 1 model, estimated \$3\.00, as session import-usage\.jsonl/,
    );
    expect(lk(berlin.dir, "usage").out).toMatch(/claude-sonnet-5-5[\s\S]*\$3\.00/);
    expect(lk(berlin.dir, "usage", "import", "missing.jsonl").code).toBe(2);
    expect(lk(berlin.dir, "frobnicate").code).toBe(2);
  });

  it("fails with exit 2 outside a git repository", () => {
    const r = lk("/", "status");
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/not a git repository/i);
  });

  it("verifies and exports the audit log, and evaluates a policy", () => {
    const { berlin } = fixture();
    // A committed policy.yml is present in every worktree; the daemon loads it from its own root (berlin here)
    // when the first command spawns it.
    mkdirSync(join(berlin.dir, ".lanekeeper"), { recursive: true });
    writeFileSync(
      join(berlin.dir, ".lanekeeper", "policy.yml"),
      "version: 1\nrules:\n  - id: no-secrets\n    match: { paths: ['**/.env*'] }\n    effect: deny\n    message: No secrets, ask a human.\n",
    );
    const claim = lk(berlin.dir, "claim", "src/report.ts", "-m", "editing the report");
    expect(claim.code).toBe(0);
    const verify = lk(berlin.dir, "audit", "verify");
    expect(verify.code).toBe(0);
    expect(verify.out).toMatch(/audit chain is intact/);
    const exported = lk(berlin.dir, "audit", "export", "--format", "jsonl");
    expect(exported.out).toMatch(/"type":"claim\.create"/);
    // CSV has a header and one row per event.
    expect(lk(berlin.dir, "audit", "export", "--format", "csv").out).toMatch(/^seq,at,type/);

    const deny = lk(berlin.dir, "policy", "test", ".env.local");
    expect(deny.code).toBe(1);
    expect(deny.out).toMatch(/deny.*No secrets/);
    const allowed = lk(berlin.dir, "policy", "test", "src/app.ts");
    expect(allowed.code).toBe(0);
    expect(allowed.out).toMatch(/allowed by policy/);
  });
});

describe("lk sync off", () => {
  it("restarts the daemon, and the very next command finds a fresh one", () => {
    // `lk sync on|key|plain|off` stop the daemon so it rereads its settings. The next command starts a new one;
    // it must not start while the old one still holds its lock (Windows keeps files a moment after the answer).
    const { repo, berlin } = fixture();
    expect(lk(berlin.dir, "status").code).toBe(0);
    const before = pidOf(repo);
    expect(lk(berlin.dir, "sync", "off").out).toMatch(/wasn't linked/);
    const status = lk(berlin.dir, "status");
    expect(status.err).toBe("");
    expect(status.code).toBe(0);
    expect(status.out).toMatch(/moscow/);
    expect(pidOf(repo)).not.toBe(before);
  });
});

describe("lk sync intents", () => {
  it("is this clone's own opt-in, kept when the repository is linked again", () => {
    const { berlin } = fixture();
    expect(lk(berlin.dir, "sync", "intents", "on").code).toBe(2); // not linked yet
    const commonDir = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: berlin.dir,
      encoding: "utf8",
    }).stdout.trim();
    writeLink(commonDir, { apiUrl: "http://127.0.0.1:9", org: "acme", repoId: "r1" });
    expect(lk(berlin.dir, "sync", "intents").out).toMatch(/doesn't share/);
    expect(lk(berlin.dir, "sync", "intents", "on").out).toMatch(/now shares/);
    expect(readLink(commonDir)).toMatchObject({ org: "acme", shareIntents: true });
    expect(lk(berlin.dir, "sync", "intents", "off").out).toMatch(/no longer shares/);
    expect(readLink(commonDir)?.shareIntents).toBeUndefined();
    expect(lk(berlin.dir, "sync", "intents", "maybe").code).toBe(2);
  });
});

describe("lk check paths", () => {
  it("resolves the path argument against the current directory", () => {
    const { berlin } = fixture();
    expect(lk(berlin.dir, "check", "src").code).toBe(1);
    expect(lk(berlin.dir, "check", "./src/report.ts").code).toBe(1);
    expect(lk(`${berlin.dir}/src`, "check", "report.ts").code).toBe(1);
    expect(lk(berlin.dir, "check", `${berlin.dir}/src`).code).toBe(1);
    expect(lk(berlin.dir, "check", "docs").code).toBe(0);
  });
});

describe("lk telemetry", () => {
  /** Runs lk without blocking this process, so the mock endpoint can answer while the CLI waits. */
  const lkAsync = (cwd: string, env: Record<string, string>, ...args: string[]) =>
    new Promise<{ code: number }>((resolve) => {
      execFile(
        process.execPath,
        [BIN, ...args],
        { cwd, env: { ...process.env, NO_COLOR: "1", ...env }, timeout: 60_000 },
        (err) => resolve({ code: err ? Number((err as { code?: number }).code ?? 1) : 0 }),
      );
    });

  it("sends one anonymous event per command only after `lk telemetry on`, and never with DO_NOT_TRACK=1", async () => {
    const home = mkdtempSync(join(tmpdir(), "lk-home-"));
    const endpoint = await mockServer(() => ({ body: {} }));
    const repo = makeRepo({ "src/a.ts": "export const a = 1;\n" });
    repos.push(repo);
    const env = { LANEKEEPER_HOME: home, LANEKEEPER_TELEMETRY_URL: endpoint.url };
    try {
      await lkAsync(repo.dir, env, "doctor");
      expect(endpoint.requests).toHaveLength(0); // off by default
      await lkAsync(repo.dir, env, "telemetry", "on");
      await lkAsync(repo.dir, env, "doctor");
      const events = endpoint.requests.map((r) => ({
        path: r.path,
        body: JSON.parse(r.body) as Record<string, unknown>,
      }));
      expect(events.map((e) => [e.path, e.body.command])).toEqual([
        ["/v1/telemetry", "telemetry"],
        ["/v1/telemetry", "doctor"],
      ]);
      expect(Object.keys(events[1]!.body).sort()).toEqual([
        "arch",
        "command",
        "durationMs",
        "exitCode",
        "os",
        "v",
        "version",
      ]);
      // Nothing that names the machine, the repository or its files.
      for (const r of endpoint.requests) {
        expect(r.body).not.toContain(repo.dir);
        expect(r.body).not.toContain("src/");
        expect(r.body).not.toContain(home);
      }
      await lkAsync(repo.dir, { ...env, DO_NOT_TRACK: "1" }, "doctor");
      await lkAsync(repo.dir, env, "telemetry", "off");
      await lkAsync(repo.dir, env, "doctor");
      expect(endpoint.requests).toHaveLength(2);
    } finally {
      // Stopped with this test's home: on Windows the daemon's pipe name comes from that home's key, so the
      // shared afterEach (another home) couldn't reach it and the repository would stay locked.
      await lkAsync(repo.dir, env, "daemon", "stop");
      await endpoint.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("sends nothing when no endpoint is configured, and says so", async () => {
    const saved = process.env.LANEKEEPER_TELEMETRY_URL;
    delete process.env.LANEKEEPER_TELEMETRY_URL;
    try {
      expect(telemetryUrl()).toBeNull();
      const calls: unknown[] = [];
      const event = telemetryEvent("doctor", 12, 0, "0.0.0");
      expect(event).not.toBeNull();
      await sendTelemetry(event!, async (...args) => {
        calls.push(args);
        return new Response("{}");
      });
      expect(calls).toHaveLength(0);
    } finally {
      if (saved !== undefined) process.env.LANEKEEPER_TELEMETRY_URL = saved;
    }
    const home = mkdtempSync(join(tmpdir(), "lk-home-"));
    try {
      const r = spawnSync(process.execPath, [BIN, "telemetry", "on"], {
        encoding: "utf8",
        env: { ...withoutEndpoints(), NO_COLOR: "1", LANEKEEPER_HOME: home },
        timeout: 60_000,
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("No telemetry server is configured");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

/** This process's environment without any configured Lanekeeper server or telemetry endpoint. */
function withoutEndpoints(): NodeJS.ProcessEnv {
  const { LANEKEEPER_API_URL: _api, LANEKEEPER_TELEMETRY_URL: _telemetry, ...env } = process.env;
  return env;
}

describe("team commands without a server", () => {
  it("refuse to sign in anywhere when no server is configured, instead of a built-in default", () => {
    const home = mkdtempSync(join(tmpdir(), "lk-home-"));
    try {
      for (const args of [["login"], ["whoami"], ["logout"]]) {
        const r = spawnSync(process.execPath, [BIN, ...args], {
          encoding: "utf8",
          env: { ...withoutEndpoints(), NO_COLOR: "1", LANEKEEPER_HOME: home },
          timeout: 60_000,
        });
        expect(r.status, args.join(" ")).toBe(2);
        expect(r.stderr).toContain("No team server is configured");
        expect(r.stdout).not.toContain("Open ");
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("team commands after lk login --server", () => {
  /** Runs lk without blocking this process, so the mock server can answer while the CLI waits. */
  const lkAsync = (cwd: string, env: NodeJS.ProcessEnv, ...args: string[]) =>
    new Promise<{ code: number; out: string; err: string }>((resolve) => {
      execFile(
        process.execPath,
        [BIN, ...args],
        { cwd, env: { ...env, NO_COLOR: "1" }, timeout: 60_000 },
        (err, out, stderr) =>
          resolve({ code: err ? Number((err as { code?: number }).code ?? 1) : 0, out, err: stderr }),
      );
    });

  it("lk init --team creates the team, links the repository and shows the trial and the dashboard", async () => {
    const home = mkdtempSync(join(tmpdir(), "lk-home-"));
    let orgs: { slug: string; name: string; role: string }[] = [];
    const server = await mockServer((r) => {
      if (r.path === "/v1/me") return { body: { user: { login: "dee" }, orgs } };
      if (r.path === "/v1/orgs" && r.method === "POST") {
        const { slug } = JSON.parse(r.body) as { slug: string };
        if (slug === "taken-co") return { status: 409, body: { error: { code: "taken", message: "taken" } } };
        orgs = [{ slug, name: slug, role: "owner" }];
        return { status: 201, body: { org: { slug } } };
      }
      if (r.path === "/v1/orgs/acme-corp/repos") return { body: { repo: { id: "repo_9" } } };
      if (r.path === "/v1/orgs/acme-corp/billing")
        return {
          body: {
            billing: { status: "trialing", effectivePlan: "team", trialEndsAt: "2026-12-16T00:00:00Z" },
          },
        };
      if (r.path === "/v1/auth/config") return { body: { github: true, appUrl: "https://app.example.test" } };
      return { status: 404, body: { error: { code: "not_found", message: r.path } } };
    });
    const repo = makeRepo({ "src/a.ts": "export const a = 1;\n" });
    repos.push(repo);
    repo.git("remote", "add", "origin", "git@github.com:Acme_Corp/app.git");
    const env = { ...withoutEndpoints(), LANEKEEPER_HOME: home };
    try {
      writeFileSync(
        join(home, "credentials.json"),
        JSON.stringify({ servers: { [server.url]: { token: "lk_live_x", login: "dee" } } }),
      );
      const r = await lkAsync(repo.dir, env, "init", "--yes", "--ci", "--team");
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("Created the team acme-corp.");
      // The workflow init just wrote signs in to the team with GitHub OIDC (ADR 0038).
      expect(r.out).toContain("now signs in to acme-corp with GitHub's own token");
      expect(readFileSync(join(repo.dir, ".github/workflows/lanekeeper.yml"), "utf8")).toContain(
        `          cloud-api-url: ${server.url}\n          cloud-org: acme-corp\n`,
      );
      expect(r.out).toMatch(/Linked acme_corp\/app to acme-corp/);
      expect(r.out).toContain("Team trial until 2026-12-16.");
      expect(r.out).toContain("Dashboard: https://app.example.test/acme-corp/repos/repo_9");
      expect(readLink(join(repo.dir, ".git"))).toMatchObject({ org: "acme-corp", repoId: "repo_9" });
      expect(
        JSON.parse(server.requests.find((q) => q.path === "/v1/orgs" && q.method === "POST")!.body),
      ).toEqual({
        slug: "acme-corp",
        name: "acme_corp",
      });
      // In several teams: it asks which, instead of guessing.
      orgs = [
        { slug: "acme-corp", name: "Acme", role: "owner" },
        { slug: "side", name: "Side", role: "member" },
      ];
      const several = await lkAsync(repo.dir, env, "init", "--yes", "--team");
      expect(several.code).toBe(2);
      expect(several.err).toContain("--org <acme-corp|side>");
      // A name someone else has: it says so and how to pick another.
      orgs = [];
      repo.git("remote", "set-url", "origin", "git@github.com:taken-co/app.git");
      const taken = await lkAsync(repo.dir, env, "init", "--yes", "--team");
      expect(taken.code).toBe(2);
      expect(taken.err).toContain("The team name taken-co is taken");
      expect((await lkAsync(repo.dir, env, "init", "--team", "--json")).code).toBe(2);
    } finally {
      await server.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("use the one server this machine is signed in to, with no --server or LANEKEEPER_API_URL", async () => {
    const home = mkdtempSync(join(tmpdir(), "lk-home-"));
    const server = await mockServer((r) =>
      r.path === "/v1/me"
        ? { body: { user: { login: "dee" }, orgs: [{ slug: "acme", name: "Acme", role: "owner" }] } }
        : r.path === "/v1/orgs/acme/repos"
          ? { body: { repo: { id: "repo_1" } } }
          : { status: 404, body: { error: { code: "not_found", message: "no" } } },
    );
    const repo = makeRepo({ "src/a.ts": "export const a = 1;\n" });
    repos.push(repo);
    repo.git("remote", "add", "origin", "git@github.com:acme/app.git");
    const env = { ...withoutEndpoints(), LANEKEEPER_HOME: home };
    try {
      writeFileSync(
        join(home, "credentials.json"),
        JSON.stringify({ servers: { [server.url]: { token: "lk_live_x", login: "dee" } } }),
      );
      const whoami = await lkAsync(repo.dir, env, "whoami");
      expect(whoami.code, whoami.err).toBe(0);
      expect(whoami.out).toBe(`dee on ${server.url}\n  acme (owner)\n`);
      const on = await lkAsync(repo.dir, env, "sync", "on", "--org", "acme");
      expect(on.code, on.err).toBe(0);
      expect(on.out).toMatch(/Linked acme\/app to acme/);
      expect(readLink(join(repo.dir, ".git"))?.apiUrl).toBe(server.url);
      expect(server.requests.map((r) => [r.path, r.headers.authorization])).toEqual([
        ["/v1/me", "Bearer lk_live_x"],
        ["/v1/orgs/acme/repos", "Bearer lk_live_x"],
      ]);

      // Signed in to two servers: nothing to choose from, so the clear error again.
      writeFileSync(
        join(home, "credentials.json"),
        JSON.stringify({
          servers: {
            [server.url]: { token: "lk_live_x", login: "dee" },
            "http://127.0.0.1:9": { token: "lk_live_y", login: "dee" },
          },
        }),
      );
      const ambiguous = await lkAsync(repo.dir, env, "whoami");
      expect(ambiguous.code).toBe(2);
      expect(ambiguous.err).toContain("No team server is configured");
    } finally {
      await server.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
