// The F2 gate (PLAN-V3.md): on the M8 fixture harness (bare origin, fake GitHub API, real merges), six pull requests
// with an R2 pair and a migration pair land in the merge planner's order with main green after every merge; a
// policy-protected one waits for an approval; a run cancelled while testing or merging loses nothing.
// (A combined failure removing only the culprit is in land.test.ts.)
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LandingEntry, type LandingQueue, LandingQueueSchema } from "@lanekeeper/protocol";
import { repoIdFromRemote } from "@lanekeeper/protocol/ids";
import { afterEach, describe, expect, it } from "vitest";
import { type GitHubFixture, githubFixture } from "../../../e2e/fixtures/github.ts";
import { makeRepo } from "../../../e2e/fixtures/make-repo.ts";
import { run } from "../src/run.ts";

const NOW = "2026-12-01T11:00:00.000Z";
const LABEL = "lanekeeper:land";
const API = "https://lk.test";

const AUTH = "export function login(user) {\n  return user.length > 0;\n}\n";
// The project's tests: the report must honour `remember`, which only the API change (#2) makes login do.
const CHECK = `import { existsSync } from "node:fs";
if (existsSync("src/report.js")) {
  const { report } = await import("./src/report.js");
  if (report() !== false) { console.error("Error: report() ignores remember: false"); process.exit(1); }
}
console.log("tests pass");
`;

let cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.reverse()) await c();
  cleanups = [];
});

/** The team service's queue routes, in memory (version check and the contract's schema), optionally pre-filled. */
function teamService(seed: (q: LandingQueue) => LandingQueue = (q) => q) {
  const empty: LandingQueue = { repoId: "r1", baseRef: "main", version: 0, updatedAt: NOW, entries: [] };
  let stored: LandingQueue | null = seed(empty) === empty ? null : seed(empty);
  const key = repoIdFromRemote("https://github.com/acme/app");
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin !== API) return fetch(input, init);
    if (url.pathname === "/v1/orgs") return json(200, { orgs: [{ slug: "acme" }] });
    if (url.pathname === "/v1/orgs/acme/repos") return json(200, { repos: [{ id: "r1", repo_key: key }] });
    if (url.pathname === "/v1/orgs/acme/policy") return json(200, { yaml: null });
    if (url.pathname !== "/v1/repos/r1/queue")
      return json(404, { error: { code: "not_found", message: "" } });
    const current = stored ?? empty;
    if ((init?.method ?? "GET") === "GET") return json(200, current);
    const next = LandingQueueSchema.parse(JSON.parse(String(init?.body)));
    if (next.version !== current.version)
      return json(409, { error: { code: "stale_version", message: "stale" }, queue: current });
    stored = { ...next, version: current.version + 1 };
    return json(200, stored);
  }) as typeof fetch;
  return { fetch: fetchFn, queue: () => stored };
}

const POLICY = `rules:
  - id: payments-review
    match:
      paths: ["src/payments/**"]
    ci:
      requireApproval: true
`;

async function setup() {
  const repo = makeRepo({
    "package.json": '{ "type": "module" }\n',
    "src/auth.js": AUTH,
    "src/app.js": 'import { login } from "./auth.js";\nexport const main = () => login("x");\n',
    "check.js": CHECK,
    "db/migrations/20260101000000_users.sql": "CREATE TABLE users (id integer primary key);\n",
    ".lanekeeper/policy.yml": POLICY,
  });
  cleanups.push(() => repo.cleanup());
  const branch = (name: string, files: Record<string, string>) => {
    const wt = repo.addWorktree(name);
    wt.write(files);
    wt.commit(name);
  };
  // The R2 pair: #2 changes login's signature; #1 (older, so first by age alone) is a new user of the new signature.
  branch("report", {
    "src/report.js":
      'import { login } from "./auth.js";\n\nexport function report() {\n  return login("admin", { remember: false });\n}\n',
  });
  branch("remember", {
    "src/auth.js":
      "export function login(user, opts = { remember: true }) {\n  return user.length > 0 && opts.remember;\n}\n",
  });
  branch("docs", { "README.md": "# app\n\nHow to run it.\n" });
  // The migration pair: #5 was opened before #4 and changes the same table, so its migration goes first.
  branch("email-index", {
    "db/migrations/20260104000000_email_index.sql": "CREATE INDEX users_email ON users (email);\n",
  });
  branch("email", { "db/migrations/20260103000000_email.sql": "ALTER TABLE users ADD COLUMN email text;\n" });
  branch("payments", { "src/payments/charge.js": "export const charge = (cents) => cents > 0;\n" });
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "lk-land-gate-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const pulls = [
    { number: 1, title: "Weekly report", branch: "report", createdAt: "2026-01-01T00:00:00Z" },
    { number: 2, title: "Remember me", branch: "remember", createdAt: "2026-01-02T00:00:00Z" },
    { number: 3, title: "Docs", branch: "docs", createdAt: "2026-01-03T00:00:00Z" },
    { number: 4, title: "Email index", branch: "email-index", createdAt: "2026-01-05T00:00:00Z" },
    { number: 5, title: "Email column", branch: "email", createdAt: "2026-01-04T00:00:00Z" },
    { number: 6, title: "Charge", branch: "payments", createdAt: "2026-01-06T00:00:00Z" },
  ].map((p) => ({ ...p, labels: [LABEL] }));
  const gh = await githubFixture(repo, pulls, root);
  cleanups.push(() => gh.close());
  gh.permissions = { boss: "write" };
  return { gh, root };
}

const headOf = (gh: GitHubFixture, n: number) => String((gh.pull(n).head as { sha: string }).sha);
const approve = (gh: GitHubFixture, n: number) =>
  gh.reviews.set(n, [{ user: { login: "boss" }, state: "APPROVED", commit_id: headOf(gh, n) }]);

async function land(gh: GitHubFixture, root: string, cloud: ReturnType<typeof teamService>) {
  const eventPath = join(root, "event.json");
  writeFileSync(eventPath, "{}");
  const summary = join(root, "summary.md");
  writeFileSync(summary, "");
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env))
    if (!k.startsWith("INPUT_") && !k.startsWith("GITHUB_")) env[k] = v;
  Object.assign(env, {
    GITHUB_REPOSITORY: gh.repository,
    GITHUB_API_URL: gh.apiUrl,
    GITHUB_EVENT_NAME: "schedule",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_WORKSPACE: gh.workspace,
    GITHUB_STEP_SUMMARY: summary,
    GITHUB_RUN_ID: "77",
    RUNNER_TEMP: root,
    INPUT_TOKEN: "test-token",
    INPUT_MODE: "land",
    "INPUT_CLOUD-TOKEN": "lk_ci",
    "INPUT_CLOUD-API-URL": API,
    "INPUT_TEST-COMMAND": "node check.js",
  });
  const log: string[] = [];
  const code = await run(env, { write: (l) => log.push(l), fetch: cloud.fetch, now: () => NOW });
  return { code, log, summary: readFileSync(summary, "utf8") };
}

/** Runs the project's tests on every commit of the origin's main since `since` (each merge GitHub made). */
function mainGreenAfterEachMerge(gh: GitHubFixture, root: string, since: string): number {
  const git = (...args: string[]) =>
    execFileSync("git", ["--git-dir", gh.origin, ...args], { encoding: "utf8" }).trim();
  const merges = git("rev-list", "--first-parent", "--reverse", `${since}..main`).split("\n").filter(Boolean);
  // One clone, checked out at each merge in turn (plain git, so it runs the same on Windows).
  const dir = join(mkdtempSync(join(root, "main-")), "app");
  execFileSync("git", ["clone", "-q", "--no-checkout", gh.origin, dir]);
  for (const commit of merges) {
    execFileSync("git", ["-C", dir, "checkout", "-q", "--force", commit]);
    execFileSync("git", ["-C", dir, "clean", "-fdxq"]);
    execFileSync("node", ["check.js"], { cwd: dir, stdio: "pipe" }); // throws when main is red
  }
  return merges.length;
}

const byPr = (q: LandingQueue | null) => Object.fromEntries((q?.entries ?? []).map((e) => [e.pr, e]));

describe("landing queue, the F2 gate", () => {
  it("lands six pull requests in the planner's order with main green after each, holding the policy-protected one for approval", async () => {
    const { gh, root } = await setup();
    const cloud = teamService();
    const start = execFileSync("git", ["--git-dir", gh.origin, "rev-parse", "main"], {
      encoding: "utf8",
    }).trim();
    // The migrations need a human (triage); their reviewers approved them already.
    approve(gh, 4);
    approve(gh, 5);
    await land(gh, root, cloud);
    expect(gh.merges.map((m) => m.pr)).toEqual([2, 1, 3, 5, 4]);
    const q = byPr(cloud.queue());
    expect(q[1]?.after).toEqual([2]); // the API change first, though #1 is older
    expect(q[4]?.after).toEqual([5]); // the older pull request's migration first
    // Protected by the repository policy: waits until someone with write access approves it.
    expect(q[6]).toMatchObject({ state: "waiting_approval", tier: "needs_human" });
    approve(gh, 6);
    await land(gh, root, cloud);
    expect(gh.merges.map((m) => m.pr)).toEqual([2, 1, 3, 5, 4, 6]);
    expect(byPr(cloud.queue())[6]).toMatchObject({ state: "landed", approvedBy: "boss" });
    expect(mainGreenAfterEachMerge(gh, root, start)).toBe(6);
  }, 180_000);

  it("picks up a run cancelled while testing: the pull request goes back in line and lands", async () => {
    const { gh, root } = await setup();
    for (const n of [1, 2, 4, 5, 6]) gh.label(n, []);
    const cut: LandingEntry = {
      pr: 3,
      headSha: headOf(gh, 3),
      state: "testing",
      via: "label",
      tier: "contained",
      enqueuedAt: NOW,
      updatedAt: NOW,
      attempts: 1,
    };
    const cloud = teamService((q) => ({ ...q, version: 4, entries: [cut] }));
    await land(gh, root, cloud);
    expect(gh.merges.map((m) => m.pr)).toEqual([3]);
    expect(byPr(cloud.queue())[3]).toMatchObject({ state: "landed", attempts: 2 });
  }, 120_000);

  it("records a pull request GitHub merged before the cancelled run could say so as landed, without merging twice", async () => {
    const { gh, root } = await setup();
    for (const n of [1, 2, 4, 5, 6]) gh.label(n, []);
    // The cancelled run had asked GitHub to merge #3, then stopped before writing `landed`.
    const merged = await fetch(`${gh.apiUrl}/repos/acme/app/pulls/3/merge`, {
      method: "PUT",
      headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
      body: JSON.stringify({ sha: headOf(gh, 3), merge_method: "merge" }),
    });
    expect(merged.status).toBe(200);
    const cut: LandingEntry = {
      pr: 3,
      headSha: headOf(gh, 3),
      state: "merging",
      via: "label",
      tier: "contained",
      enqueuedAt: NOW,
      updatedAt: NOW,
      attempts: 1,
    };
    const cloud = teamService((q) => ({ ...q, version: 7, entries: [cut] }));
    await land(gh, root, cloud);
    expect(gh.merges.map((m) => m.pr)).toEqual([3]);
    expect(byPr(cloud.queue())[3]).toMatchObject({ state: "landed", attempts: 1 });
  }, 120_000);
});
