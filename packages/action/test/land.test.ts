// The landing queue (`mode: land`): syncing the queue with GitHub and ordering it (pure), then whole runs on the
// GitHub-like fixture (real git, real merges on the origin) against an in-memory team service.
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Clash, type LandingEntry, type LandingQueue, LandingQueueSchema } from "@lanekeeper/protocol";
import { repoIdFromRemote } from "@lanekeeper/protocol/ids";
import { afterEach, describe, expect, it } from "vitest";
import { type GitHubFixture, githubFixture } from "../../../e2e/fixtures/github.ts";
import { makeRepo } from "../../../e2e/fixtures/make-repo.ts";
import type { Pull } from "../src/inputs.ts";
import { LAND_MARKER, orderQueue, type PullView, syncQueue } from "../src/land.ts";
import { run } from "../src/run.ts";

const T0 = "2026-12-01T10:00:00.000Z";
const NOW = "2026-12-01T11:00:00.000Z";
const sha = (c: string) => c.repeat(40);
const LABEL = "lanekeeper:land";

const pull = (n: number, over: Partial<Pull> = {}): Pull => ({
  number: n,
  title: `PR ${n}`,
  draft: false,
  createdAt: T0,
  author: "dev",
  headSha: sha("a"),
  headRef: `b${n}`,
  baseRef: "main",
  sameRepo: true,
  labels: [LABEL],
  ...over,
});
const entry = (pr: number, over: Partial<LandingEntry> = {}): LandingEntry => ({
  pr,
  headSha: sha("a"),
  state: "queued",
  via: "label",
  tier: "contained",
  enqueuedAt: T0,
  updatedAt: T0,
  attempts: 0,
  ...over,
});
const queue = (entries: LandingEntry[]): LandingQueue => ({
  repoId: "r1",
  baseRef: "main",
  version: 3,
  updatedAt: T0,
  entries,
});
const views = (...list: PullView[]) => new Map(list.map((v) => [v.pull.number, v]));
const sync = (q: LandingQueue, v: Map<number, PullView>) => syncQueue(q, v, { label: LABEL, now: NOW });
const byPr = (q: LandingQueue) => Object.fromEntries(q.entries.map((e) => [e.pr, e]));

describe("syncing the landing queue with GitHub", () => {
  it("removes pull requests that closed, lost the label or come from a fork", () => {
    const q = queue([entry(1), entry(2), entry(3, { via: "dashboard" }), entry(4)]);
    const next = byPr(
      sync(
        q,
        views(
          { pull: pull(2, { labels: [] }), tier: "contained" },
          { pull: pull(3, { labels: [] }), tier: "contained" },
          { pull: pull(4, { sameRepo: false }), tier: "contained" },
        ),
      ),
    );
    expect(next[1]).toMatchObject({ state: "removed", removedBecause: "closed", updatedAt: NOW });
    expect(next[2]).toMatchObject({ state: "removed", removedBecause: "dequeued" });
    // Joined from the dashboard: the label isn't what keeps it in line.
    expect(next[3]).toMatchObject({ state: "queued" });
    expect(next[4]).toMatchObject({ state: "removed", removedBecause: "rejected" });
    expect(LandingQueueSchema.safeParse(sync(q, views())).success).toBe(true);
  });

  it("adds labeled pull requests, waiting for approval when they need a human or have no triage", () => {
    const next = byPr(
      sync(
        queue([]),
        views(
          { pull: pull(5), tier: "contained" },
          { pull: pull(6), tier: "needs_human" },
          { pull: pull(7) },
          { pull: pull(8), tier: "needs_human", approvedBy: "boss" },
          { pull: pull(9, { labels: [] }), tier: "contained" },
          { pull: pull(10, { sameRepo: false }), tier: "contained" },
        ),
      ),
    );
    expect(Object.keys(next).map(Number)).toEqual([5, 6, 7, 8]);
    expect(next[5]).toMatchObject({ state: "queued", via: "label", enqueuedAt: NOW, attempts: 0 });
    expect(next[6]?.state).toBe("waiting_approval");
    expect(next[7]?.state).toBe("waiting_approval");
    expect(next[8]).toMatchObject({ state: "queued", approvedBy: "boss" });
  });

  it("drops an approval when the head changes, and sends interrupted runs back in line", () => {
    const q = queue([
      entry(1, { tier: "needs_human", approvedBy: "boss" }),
      entry(2, { state: "testing", attempts: 1 }),
      entry(3, { state: "merging", attempts: 1 }),
    ]);
    const next = byPr(
      sync(
        q,
        views(
          { pull: pull(1, { headSha: sha("b") }), tier: "needs_human" },
          { pull: pull(2), tier: "contained" },
          { pull: pull(3), tier: "contained" },
        ),
      ),
    );
    expect(next[1]).toMatchObject({ state: "waiting_approval", headSha: sha("b"), updatedAt: NOW });
    expect(next[1]).not.toHaveProperty("approvedBy");
    expect(next[2]).toMatchObject({ state: "queued", attempts: 1 });
    expect(next[3]).toMatchObject({ state: "queued" });
  });

  it("leaves an unchanged entry exactly as it was", () => {
    const e = entry(1);
    expect(sync(queue([e]), views({ pull: pull(1), tier: "contained" })).entries[0]).toBe(e);
  });

  it("orders by the merge planner: an API change before the pull request that uses it", () => {
    const clash: Clash = {
      id: "k1",
      rule: "R2",
      severity: "high",
      confidence: 0.9,
      lanes: ["pr-2", "pr-1"],
      symbols: ["ts:src/auth.ts#login"],
      files: ["src/auth.ts"],
      summary: "login's signature changed",
      detail: "d",
      suggestion: "s",
      firstSeenAt: T0,
      lastSeenAt: T0,
      state: "open",
    };
    const done = entry(9, { state: "landed" });
    const q = orderQueue(queue([entry(1), entry(2), entry(3), done]), [clash]);
    expect(q.entries.map((e) => e.pr)).toEqual([2, 1, 3, 9]);
    expect(byPr(q)[1]?.after).toEqual([2]);
    expect(byPr(q)[2]).not.toHaveProperty("after");
  });
});

// ---- whole runs

const AUTH = "export function login(user: string): boolean {\n  return user.length > 0;\n}\n";
const LIMITS = "min=1\n# keep\n# these\n# apart\n# so git\n# merges\nmax=10\n";
const CHECK = `const t = require("node:fs").readFileSync("limits.txt", "utf8");
const n = (k) => Number(new RegExp(k + "=(\\\\d+)").exec(t)[1]);
if (n("min") > n("max")) { console.error("Error: min " + n("min") + " is above max " + n("max")); process.exit(1); }
`;
const API = "https://lk.test";

let cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.reverse()) await c();
  cleanups = [];
});

/** The team service's queue routes, in memory: version checks and the contract's schema, like the real one. */
function teamService() {
  let stored: LandingQueue | null = null;
  const key = repoIdFromRemote("https://github.com/acme/app");
  const writes: LandingQueue[] = [];
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin !== API) return fetch(input, init);
    const path = url.pathname;
    if (path === "/v1/orgs") return json(200, { orgs: [{ slug: "acme" }] });
    if (path === "/v1/orgs/acme/repos") return json(200, { repos: [{ id: "r1", repo_key: key }] });
    if (path !== "/v1/repos/r1/queue") return json(404, { error: { code: "not_found", message: path } });
    const current = stored ?? { repoId: "r1", baseRef: "main", version: 0, updatedAt: T0, entries: [] };
    if ((init?.method ?? "GET") === "GET") return json(200, current);
    const next = LandingQueueSchema.parse(JSON.parse(String(init?.body)));
    if (next.version !== current.version)
      return json(409, { error: { code: "stale_version", message: "stale" }, queue: current });
    stored = { ...next, version: current.version + 1 };
    writes.push(stored);
    return json(200, stored);
  }) as typeof fetch;
  return { fetch: fetchFn, writes, queue: () => stored };
}

async function setup() {
  const repo = makeRepo({
    "src/auth.ts": AUTH,
    "src/app.ts": 'import { login } from "./auth";\nexport const main = () => login("x");\n',
    "limits.txt": LIMITS,
    "check.js": CHECK,
  });
  cleanups.push(() => repo.cleanup());
  const branch = (name: string, files: Record<string, string>) => {
    const wt = repo.addWorktree(name);
    wt.write(files);
    wt.commit(name);
  };
  branch("remember-me", {
    "src/auth.ts": AUTH.replace("login(user: string)", "login(user: string, opts: { remember: boolean })"),
  });
  branch("lower-max", { "limits.txt": LIMITS.replace("max=10", "max=5") });
  branch("raise-min", { "limits.txt": LIMITS.replace("min=1", "min=6") });
  branch("docs", { "README.md": "# app\n\nHow to run it.\n" });
  branch("other", { "NOTES.md": "notes\n" });
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "lk-land-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const gh = await githubFixture(
    repo,
    [
      { number: 1, title: "Remember me", branch: "remember-me", labels: [LABEL] },
      { number: 3, title: "Lower max", branch: "lower-max", labels: [LABEL] },
      { number: 4, title: "Raise min", branch: "raise-min", labels: [LABEL] },
      { number: 6, title: "Docs", branch: "docs", labels: [LABEL] },
      { number: 8, title: "Other", branch: "other" },
    ],
    root,
  );
  cleanups.push(() => gh.close());
  return { gh, root, cloud: teamService() };
}

async function land(
  s: { gh: GitHubFixture; root: string; cloud: ReturnType<typeof teamService> },
  inputs: Record<string, string> = {},
) {
  const eventPath = join(s.root, "event.json");
  writeFileSync(eventPath, "{}");
  const summary = join(s.root, "summary.md");
  writeFileSync(summary, "");
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env))
    if (!k.startsWith("INPUT_") && !k.startsWith("GITHUB_")) env[k] = v;
  Object.assign(env, {
    GITHUB_REPOSITORY: s.gh.repository,
    GITHUB_API_URL: s.gh.apiUrl,
    GITHUB_EVENT_NAME: "schedule",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_WORKSPACE: s.gh.workspace,
    GITHUB_STEP_SUMMARY: summary,
    GITHUB_RUN_ID: "4242",
    RUNNER_TEMP: s.root,
    INPUT_TOKEN: "test-token",
    INPUT_MODE: "land",
    "INPUT_CLOUD-TOKEN": "lk_ci",
    "INPUT_CLOUD-API-URL": API,
    "INPUT_TEST-COMMAND": "node check.js",
    ...Object.fromEntries(Object.entries(inputs).map(([k, v]) => [`INPUT_${k.toUpperCase()}`, v])),
  });
  const log: string[] = [];
  const code = await run(env, { write: (l) => log.push(l), fetch: s.cloud.fetch, now: () => NOW });
  return { code, log, summary: readFileSync(summary, "utf8") };
}

describe("Lanekeeper GitHub Action, mode: land", () => {
  it("lands what passes on the base as it is now, removes what fails together, and holds what needs a human", async () => {
    const s = await setup();
    const r = await land(s);
    expect(r.code).toBe(0);
    expect(s.gh.merges.map((m) => [m.pr, m.method])).toEqual([
      [3, "merge"],
      [6, "merge"],
    ]);
    const q = byPr(s.cloud.queue()!);
    expect(q[1]).toMatchObject({ state: "waiting_approval", tier: "needs_human" });
    expect(q[3]).toMatchObject({
      state: "landed",
      attempts: 1,
      runUrl: "https://github.com/acme/app/actions/runs/4242",
    });
    // #4 passes alone but not on top of #3, which just landed: only #4 leaves, saying what failed and with what.
    expect(q[4]).toMatchObject({
      state: "removed",
      removedBecause: "failed_together",
      failure: { step: "test", exitCode: 1, with: [3] },
    });
    expect(q[6]?.state).toBe("landed");
    expect(q[8]).toBeUndefined();
    const comment = s.gh.comments.get(4)?.find((c) => c.body.includes(LAND_MARKER));
    expect(comment?.body).toMatch(/min 6 is above max 5/);
    expect(r.summary).toMatch(/Landed this run: #3, #6/);
    // Every write was a move the state machine allows (the in-memory service checks the schema; the real one more).
    expect(s.cloud.writes.length).toBeGreaterThan(4);
  }, 120_000);

  it("lands a pull request that needs a human once someone with write access approves its head", async () => {
    const s = await setup();
    s.gh.label(3, []);
    s.gh.label(4, []);
    s.gh.label(6, []);
    await land(s);
    expect(byPr(s.cloud.queue()!)[1]?.state).toBe("waiting_approval");
    const head = String((s.gh.pull(1).head as { sha: string }).sha);
    // A reader's approval doesn't count; an approval of an older head doesn't either.
    s.gh.reviews.set(1, [
      { user: { login: "reader" }, state: "APPROVED", commit_id: head },
      { user: { login: "boss" }, state: "APPROVED", commit_id: sha("0") },
    ]);
    s.gh.permissions = { boss: "write" };
    await land(s);
    expect(s.gh.merges).toEqual([]);
    s.gh.reviews.get(1)!.push({ user: { login: "boss" }, state: "APPROVED", commit_id: head });
    await land(s);
    expect(s.gh.merges.map((m) => m.pr)).toEqual([1]);
    expect(byPr(s.cloud.queue()!)[1]).toMatchObject({ state: "landed", approvedBy: "boss" });
  }, 120_000);

  it("puts a pull request back in line when GitHub won't merge it, and stops", async () => {
    const s = await setup();
    s.gh.mergeStatus = 405;
    const r = await land(s);
    expect(r.code).toBe(0);
    expect(r.log.join("\n")).toMatch(/didn't merge #3: GitHub can't merge it yet/);
    const q = byPr(s.cloud.queue()!);
    expect(q[3]).toMatchObject({ state: "queued", attempts: 1 });
    expect(q[6]?.state).toBe("queued");
  }, 120_000);

  it("does nothing without a team server, and says so", async () => {
    const s = await setup();
    const r = await land(s, { "cloud-api-url": "" });
    expect(r.code).toBe(0);
    expect(r.log.join("\n")).toMatch(/landing queue keeps its state on your team server/);
    expect(s.gh.merges).toEqual([]);
  }, 120_000);
});
