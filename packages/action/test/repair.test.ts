// The repair job (`mode: repair`, PLAN-V3 F3 gate) on the GitHub-like fixture: real git, a bare origin the fix is
// pushed to, and a scripted fake agent so the run is deterministic. R2, R3 and R6 are repaired end to end; a wrong
// fix, a timed-out agent, a failing agent and an agent that changes nothing push nothing and tell a person.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type GitHubFixture, githubFixture } from "../../../e2e/fixtures/github.ts";
import { makeRepo } from "../../../e2e/fixtures/make-repo.ts";
import { REPAIR_MARKER } from "../src/repair.ts";
import { run } from "../src/run.ts";

const AUTH = "export function login(user) {\n  return user.length > 0;\n}\n";
const UTIL = "export function format(d) {\n  return String(d);\n}\n";
const REPORT = 'import { login } from "./auth.js";\n\nexport const report = () => login("a");\n';
const DATES = 'import { format } from "./util.js";\n\nexport const today = () => format(1);\n';
// The project's tests: the report must pass `remember`, which only the new login (#1) honours.
const CHECK = `import { existsSync } from "node:fs";
if (existsSync("src/report.js")) {
  const { report } = await import("./src/report.js");
  if (report() !== false) { console.error("Error: report() ignores remember"); process.exit(1); }
}
`;

let cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.reverse()) await c();
  cleanups = [];
});

async function setup() {
  const repo = makeRepo({
    "package.json": '{ "type": "module" }\n',
    "src/auth.js": AUTH,
    "src/util.js": UTIL,
    "src/types.ts": "export interface User {\n  name: string;\n}\n",
    "check.js": CHECK,
  });
  cleanups.push(() => repo.cleanup());
  const branch = (name: string, files: Record<string, string>) => {
    const wt = repo.addWorktree(name);
    wt.write(files);
    wt.commit(name);
  };
  branch("remember", {
    "src/auth.js":
      "export function login(user, opts) {\n  return user.length > 0 && opts.remember !== false && 'secret-body';\n}\n",
  });
  branch("report", { "src/report.js": REPORT });
  branch("rename", { "src/util.js": UTIL.replace("format(d)", "formatDate(d)") });
  branch("dates", { "src/dates.js": DATES });
  branch("user-id", { "src/types.ts": "export interface User {\n  name: string;\n  id: number;\n}\n" });
  branch("admin", {
    "src/admin.ts": 'import type { User } from "./types";\n\nexport const admin: User = { name: "root" };\n',
  });
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "lk-repair-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const gh = await githubFixture(
    repo,
    [
      // A hostile title: it must never mention a team or render a link in Lanekeeper's comment.
      { number: 1, title: "Remember me @acme/everyone see [this](https://evil.example)", branch: "remember" },
      { number: 2, title: "Weekly report", branch: "report" },
      { number: 3, title: "Rename format", branch: "rename" },
      { number: 4, title: "Dates", branch: "dates" },
      { number: 5, title: "User id", branch: "user-id" },
      { number: 6, title: "Admin", branch: "admin" },
    ],
    root,
  );
  cleanups.push(() => gh.close());
  return { gh, root };
}

/** A scripted agent: saves the prompt it got, then applies `edits` (file → [from, to]) in the clone. */
function agent(root: string, name: string, edits: Record<string, [string, string]>, extra = ""): string {
  const script = join(root, `${name}.mjs`);
  writeFileSync(
    script,
    `import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(join(root, `${name}.prompt`))}, readFileSync(process.env.LANEKEEPER_REPAIR_PROMPT_FILE, "utf8"));
for (const [file, [from, to]] of Object.entries(${JSON.stringify(edits)})) {
  writeFileSync(file, readFileSync(file, "utf8").replace(from, to));
}
${extra}`,
  );
  return `node "${script}"`;
}

async function repair(gh: GitHubFixture, root: string, pr: number, inputs: Record<string, string>) {
  const eventPath = join(root, `event-${pr}.json`);
  writeFileSync(eventPath, JSON.stringify({ pull_request: gh.pull(pr) }));
  const summary = join(root, "summary.md");
  const output = join(root, "output.txt");
  writeFileSync(summary, "");
  writeFileSync(output, "");
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env))
    if (!k.startsWith("INPUT_") && !k.startsWith("GITHUB_")) env[k] = v;
  Object.assign(env, {
    GITHUB_REPOSITORY: gh.repository,
    GITHUB_API_URL: gh.apiUrl,
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_WORKSPACE: gh.workspace,
    GITHUB_STEP_SUMMARY: summary,
    GITHUB_OUTPUT: output,
    RUNNER_TEMP: root,
    INPUT_TOKEN: "test-token",
    INPUT_MODE: "repair",
    AGENT_API_KEY: "sk-test",
    ...Object.fromEntries(Object.entries(inputs).map(([k, v]) => [`INPUT_${k.toUpperCase()}`, v])),
  });
  const log: string[] = [];
  const code = await run(env, { write: (l) => log.push(l), now: () => "2026-12-01T12:00:00.000Z" });
  return { code, log: log.join("\n"), output: readFileSync(output, "utf8") };
}

const originHead = (gh: GitHubFixture, branch: string) =>
  execFileSync("git", ["--git-dir", gh.origin, "rev-parse", `refs/heads/${branch}`], {
    encoding: "utf8",
  }).trim();
const originFile = (gh: GitHubFixture, branch: string, path: string) =>
  execFileSync("git", ["--git-dir", gh.origin, "show", `refs/heads/${branch}:${path}`], { encoding: "utf8" });
const commentOf = (gh: GitHubFixture, pr: number) =>
  gh.comments.get(pr)?.find((c) => c.body.includes(REPAIR_MARKER))?.body ?? "";

describe("Lanekeeper GitHub Action, mode: repair", () => {
  it("repairs an R2 break with the agent, checks it, and pushes it to the pull request's branch", async () => {
    const { gh, root } = await setup();
    const before = originHead(gh, "report");
    const fix = agent(
      root,
      "fix",
      { "src/report.js": ['login("a")', 'login("a", { remember: false })'] },
      'if (process.env.AGENT_API_KEY !== "sk-test" || process.env.INPUT_TOKEN) process.exit(9);',
    );
    const r = await repair(gh, root, 2, {
      "repair-command": fix,
      "repair-env": "AGENT_API_KEY",
      "test-command": "node check.js",
    });
    expect(r.code).toBe(0);
    expect(r.output).toContain("repair-outcome=resolved");
    expect(originHead(gh, "report")).not.toBe(before);
    expect(originFile(gh, "report", "src/report.js")).toContain('login("a", { remember: false })');
    const comment = commentOf(gh, 2);
    expect(comment).toMatch(/Lanekeeper repair: Fixed/);
    // Says what was built, and on what: the base with the change it adapts to.
    expect(comment).toContain("the build and tests pass on `main` with #1 merged in");
    expect(comment).not.toMatch(/@acme|\]\(https:/);
    // The prompt holds the engine's facts: the uses to change and the new signature, never the other change's body.
    const prompt = readFileSync(join(root, "fix.prompt"), "utf8");
    expect(prompt).toContain("<facts>");
    expect(prompt).toContain("- src/report.js:3 (a call with 1 argument; it now takes 2)");
    expect(prompt).toContain("Changed by: #1 Remember me");
    expect(prompt).not.toContain("secret-body");
  }, 180_000);

  it("repairs R3 (a renamed function) and R6 (a changed type) the same way", async () => {
    const { gh, root } = await setup();
    const rename = agent(
      root,
      "rename",
      {
        "src/dates.js": ["import { format } from", "import { formatDate } from"],
      },
      'const f = "src/dates.js"; writeFileSync(f, readFileSync(f, "utf8").replace("format(1)", "formatDate(1)"));',
    );
    const r3 = await repair(gh, root, 4, { "repair-command": rename });
    expect(r3.output).toContain("repair-outcome=resolved");
    expect(originFile(gh, "dates", "src/dates.js")).toContain("formatDate(1)");
    // No build or test command: the comment doesn't claim one ran.
    expect(commentOf(gh, 4)).toContain("(no build or test command is set, so nothing was built)");
    const renamePrompt = readFileSync(join(root, "rename.prompt"), "utf8");
    expect(renamePrompt).toContain("was renamed to js:src/util.js#formatDate");
    expect(renamePrompt).not.toContain("it now takes");

    // A changed shape is confirmed only by the project's own check (here standing in for its type check).
    const shape = agent(root, "shape", { "src/admin.ts": ['{ name: "root" }', '{ name: "root", id: 0 }'] });
    const unchecked = await repair(gh, root, 6, { "repair-command": shape, "repair-push": "false" });
    expect(unchecked.output).toContain("repair-outcome=still_clashing");
    const typecheck = `node -e "const t=require('fs').readFileSync('src/admin.ts','utf8'); process.exit(/id:/.test(t)?0:1)"`;
    const r6 = await repair(gh, root, 6, { "repair-command": shape, "test-command": typecheck });
    expect(r6.output).toContain("repair-outcome=resolved");
    expect(originFile(gh, "admin", "src/admin.ts")).toContain("id: 0");
  }, 180_000);

  it("rejects a wrong fix: nothing is pushed and a person is told", async () => {
    const { gh, root } = await setup();
    const before = originHead(gh, "report");
    const wrong = agent(root, "wrong", { "src/report.js": ['login("a")', 'login("b")'] });
    const r = await repair(gh, root, 2, { "repair-command": wrong, "test-command": "node check.js" });
    expect(r.output).toContain("repair-outcome=still_clashing");
    expect(originHead(gh, "report")).toBe(before);
    expect(commentOf(gh, 2)).toMatch(/Not fixed: the clash is still there[\s\S]*Nothing was pushed/);
  }, 180_000);

  it("fails open when the agent times out, errors or changes nothing", async () => {
    const { gh, root } = await setup();
    const before = originHead(gh, "report");
    const slow = await repair(gh, root, 2, {
      "repair-command": 'node -e "setTimeout(() => {}, 60000)"',
      "repair-timeout-minutes": "0.05",
    });
    expect(slow.code).toBe(0);
    expect(slow.output).toContain("repair-outcome=timed_out");
    const broken = await repair(gh, root, 2, { "repair-command": 'node -e "process.exit(4)"' });
    expect(broken.output).toContain("repair-outcome=agent_failed");
    const idle = await repair(gh, root, 2, { "repair-command": 'node -e "0"' });
    expect(idle.output).toContain("repair-outcome=no_change");
    expect(originHead(gh, "report")).toBe(before);
  }, 180_000);

  it("only checks with repair-push: false, and never runs for a fork or without a command", async () => {
    const { gh, root } = await setup();
    const before = originHead(gh, "report");
    const fix = agent(root, "fix", { "src/report.js": ['login("a")', 'login("a", { remember: false })'] });
    const r = await repair(gh, root, 2, { "repair-command": fix, "repair-push": "false" });
    expect(r.output).toContain("repair-outcome=resolved");
    expect(originHead(gh, "report")).toBe(before);
    expect(commentOf(gh, 2)).toContain("wasn't pushed (`repair-push: false`)");
    expect((await repair(gh, root, 2, {})).log).toContain("needs repair-command");
    expect((await repair(gh, root, 1, { "repair-command": fix })).log).toContain("Nothing to repair");
  }, 180_000);
});
