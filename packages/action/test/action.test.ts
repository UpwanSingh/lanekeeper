// The Action end to end on a GitHub-like fixture: real git (bare origin, refs/pull/N/head, shallow checkout),
// the real REST client against a local fake API, real build/test commands for the combined check.

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { repoIdFromRemote } from "@lanekeeper/protocol/ids";
import { afterEach, describe, expect, it } from "vitest";
import { type GitHubFixture, githubFixture } from "../../../e2e/fixtures/github.ts";
import { makeRepo } from "../../../e2e/fixtures/make-repo.ts";
import { commandEnv } from "../src/analyze.ts";
import { MARKER, run } from "../src/index.ts";

const AUTH = "export function login(user: string): boolean {\n  return user.length > 0;\n}\n";
const LIMITS = "min=1\n# keep\n# these\n# apart\n# so git\n# merges\nmax=10\n";
// Fails when the limits contradict each other: neither pull request alone causes it.
const CHECK = `const t = require("node:fs").readFileSync("limits.txt", "utf8");
const n = (k) => Number(new RegExp(k + "=(\\\\d+)").exec(t)[1]);
if (n("min") > n("max")) { console.error("Error: min " + n("min") + " is above max " + n("max")); process.exit(1); }
console.log("limits ok");
`;

let cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.reverse()) await c();
  cleanups = [];
});

/** A pull request that adds a broken call and a config that would hide it (`ignore: ["**"]`). */
const QUIET = { number: 7, title: "Quiet", branch: "quiet" };

async function setup(opts: { denyChecks?: boolean; quiet?: boolean } = {}) {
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
  branch("weekly-report", {
    "src/report.ts":
      'import { login } from "./auth";\n\nexport function report() {\n  return login("admin");\n}\n',
  });
  branch("lower-max", { "limits.txt": LIMITS.replace("max=10", "max=5") });
  branch("raise-min", { "limits.txt": LIMITS.replace("min=1", "min=6") });
  branch("fork-limits", { "limits.txt": LIMITS.replace("max=10", "max=0") });
  branch("docs", { "README.md": "# app\n\nHow to run it.\n" });
  if (opts.quiet)
    branch("quiet", {
      "src/quiet.ts": 'import { login } from "./auth";\nexport const quiet = () => login("q");\n',
      ".lanekeeper/config.yml": 'ignore:\n  - "**"\n',
    });
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "lk-action-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const gh = await githubFixture(
    repo,
    [
      { number: 1, title: "Remember me", branch: "remember-me" },
      { number: 2, title: "Weekly report", branch: "weekly-report" },
      { number: 3, title: "Lower max", branch: "lower-max" },
      { number: 4, title: "Raise min", branch: "raise-min" },
      { number: 5, title: "Fork tweak", branch: "fork-limits", fork: true },
      { number: 6, title: "Docs", branch: "docs" },
      ...(opts.quiet ? [QUIET] : []),
    ],
    root,
  );
  gh.denyChecks = opts.denyChecks ?? false;
  cleanups.push(() => gh.close());
  return { gh, root };
}

async function action(
  gh: GitHubFixture,
  root: string,
  event: { name: string; payload: Record<string, unknown> },
  inputs: Record<string, string> = {},
  extra: { env?: Record<string, string>; fetch?: typeof fetch } = {},
) {
  const eventPath = join(root, `event-${event.name}.json`);
  writeFileSync(eventPath, JSON.stringify(event.payload));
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
    GITHUB_EVENT_NAME: event.name,
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_WORKSPACE: gh.workspace,
    GITHUB_STEP_SUMMARY: summary,
    GITHUB_OUTPUT: output,
    RUNNER_TEMP: root,
    INPUT_TOKEN: "test-token",
    ...Object.fromEntries(Object.entries(inputs).map(([k, v]) => [`INPUT_${k.toUpperCase()}`, v])),
    ...extra.env,
  });
  const log: string[] = [];
  const code = await run(env, {
    write: (l) => log.push(l),
    now: () => "2026-02-01T00:00:00.000Z",
    ...(extra.fetch ? { fetch: extra.fetch } : {}),
  });
  return { code, log, summary: readFileSync(summary, "utf8"), output: readFileSync(output, "utf8") };
}

const prEvent = (gh: GitHubFixture, n: number) => ({
  name: "pull_request",
  payload: { pull_request: gh.pull(n) },
});
/** Commits files to the base branch (main) on the origin, as a merged change would. */
function commitToBase(gh: GitHubFixture, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(gh.workspace, path)), { recursive: true });
    writeFileSync(join(gh.workspace, path), text);
  }
  const git = (...args: string[]) => execFileSync("git", ["-C", gh.workspace, ...args], { stdio: "pipe" });
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "settings");
  git("push", "-q", "origin", "HEAD:main");
}

/** Checks the pull request's head out in the workspace, as actions/checkout does on pull_request. */
function checkoutPull(gh: GitHubFixture, n: number) {
  const git = (...args: string[]) => execFileSync("git", ["-C", gh.workspace, ...args], { stdio: "pipe" });
  git("fetch", "-q", "origin", `refs/pull/${n}/head`);
  git("checkout", "-q", "FETCH_HEAD");
}

const stable = (body: string) =>
  body.replace(/checked [0-9a-f]{7}/, "checked <sha>").replace(/state [0-9a-f]+/, "state <hash>");

describe("Lanekeeper GitHub Action", () => {
  it("comments, annotates and fails a pull request that breaks against another one", async () => {
    const { gh, root } = await setup();
    const r = await action(gh, root, prEvent(gh, 2), { "test-command": "node check.js" });
    expect(r.code).toBe(1);
    const [comment, ...rest] = gh.comments.get(2) ?? [];
    expect(rest).toEqual([]);
    expect(stable(comment!.body)).toMatchSnapshot();
    expect(comment!.body.startsWith(MARKER)).toBe(true);
    const [check] = gh.checkRuns;
    expect(check?.body).toMatchObject({ name: "Lanekeeper", status: "completed", conclusion: "failure" });
    expect((check!.body.output as { annotations: unknown[] }).annotations).toEqual([
      expect.objectContaining({ path: "src/report.ts", start_line: 4, annotation_level: "failure" }),
    ]);
    expect(r.summary).toContain("Breaks with #1");
    expect(r.output).toContain("verdict=breaks");
    expect(r.output).toContain("clashes=1");
    // The blast radius (PLAN-V3 F1): a high clash with another pull request needs a human.
    expect(r.output).toContain("triage-tier=needs_human");
    // The shallow checkout was deepened and every page of open pull requests was read.
    expect(gh.requests.filter((q) => q.startsWith("GET /repos/acme/app/pulls")).length).toBe(2);
  });

  it("edits its one comment in place on the next run", async () => {
    const { gh, root } = await setup();
    await action(gh, root, prEvent(gh, 2));
    await action(gh, root, prEvent(gh, 2), { "fail-on": "never" });
    expect(gh.comments.get(2)).toHaveLength(1);
    expect(gh.requests.filter((q) => q.startsWith("POST /repos/acme/app/issues/2/comments"))).toHaveLength(1);
  });

  it("ignores a person's comment that carries the report marker", async () => {
    const { gh, root } = await setup();
    gh.comments.set(2, [
      { id: 1, body: `${MARKER}\nnot a report`, user: { login: "mallory", type: "User" } },
    ]);
    await action(gh, root, prEvent(gh, 2), { "fail-on": "never" });
    const list = gh.comments.get(2)!;
    expect(list.map((c) => c.user.type)).toEqual(["User", "Bot"]);
    expect(list[0]!.body).toBe(`${MARKER}\nnot a report`);
  });

  it("reports R10 when two pull requests fail together but each passes alone, and never runs fork code", async () => {
    const { gh, root } = await setup();
    const r = await action(gh, root, prEvent(gh, 4), { "test-command": "node check.js", "fail-on": "warn" });
    const body = gh.comments.get(4)![0]!.body;
    expect(body).toContain("R10 COMBINED_FAILURE");
    expect(body).toMatch(/with #3: \*\*fails together\*\*.*min 6 is above max 5/);
    expect(body).not.toMatch(/with #5:/);
    expect(r.code).toBe(1);
    expect(stable(body)).toMatchSnapshot();
  });

  it("fails on the blast radius only when fail-on-triage asks, and says so in the check run", async () => {
    // #2's high clash already fails at fail-on: high; with fail-on: never, only fail-on-triage can fail the job.
    const quiet = await setup();
    expect((await action(quiet.gh, quiet.root, prEvent(quiet.gh, 2), { "fail-on": "never" })).code).toBe(0);
    const strict = await setup();
    const r = await action(strict.gh, strict.root, prEvent(strict.gh, 2), {
      "fail-on": "never",
      "fail-on-triage": "needs_human",
    });
    expect(r.code).toBe(1);
    expect(strict.gh.checkRuns[0]?.body).toMatchObject({ conclusion: "failure" });
  });

  it("says a pull request is safe when nothing clashes", async () => {
    const { gh, root } = await setup();
    const r = await action(gh, root, prEvent(gh, 6));
    expect(r.code).toBe(0);
    expect(gh.comments.get(6)![0]!.body).toContain("Safe to merge");
    expect(gh.checkRuns[0]?.body).toMatchObject({ conclusion: "success" });
  });

  it("can comment without a check run", async () => {
    const { gh, root } = await setup();
    await action(gh, root, prEvent(gh, 1), { mode: "comment" });
    expect(gh.comments.get(1)![0]!.body).toContain("Breaks with #2");
    expect(gh.checkRuns).toEqual([]);
  });

  it("falls back to workflow annotations when the token can't create check runs", async () => {
    const { gh, root } = await setup({ denyChecks: true });
    const r = await action(gh, root, prEvent(gh, 2), { mode: "check" });
    expect(gh.comments.get(2)).toBeUndefined();
    expect(r.log).toContainEqual(expect.stringMatching(/^::error file=src\/report.ts,line=4,title=R2 /));
    expect(r.code).toBe(1);
  });

  it("re-checks open pull requests on a push and edits comments only when the result changed", async () => {
    const { gh, root } = await setup();
    await action(gh, root, prEvent(gh, 2), { "fail-on": "never" });
    const before = gh.requests.length;
    const r = await action(gh, root, { name: "push", payload: { ref: "refs/heads/main" } });
    expect(r.code).toBe(0);
    const writes = gh.requests.slice(before).filter((q) => !q.startsWith("GET"));
    // #2's result is unchanged. #1 breaks with #2 and #3/#5 change the same line, so they get first comments;
    // #4 only fails together with #3, which a push doesn't build, and #6 is safe: neither gets a comment.
    expect(writes.some((q) => q.includes("/issues/comments/"))).toBe(false);
    expect(
      writes
        .filter((q) => q.startsWith("POST"))
        .map((q) => q.split("/")[5])
        .sort(),
    ).toEqual(["1", "3", "5"]);
  });

  it("uploads the repository's surface on a push to the default branch only, with a cloud token (ADR 0037)", async () => {
    const { gh, root } = await setup();
    const key = repoIdFromRemote(`https://github.com/${gh.repository}`);
    const puts: string[] = [];
    const team: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith("https://lk.test")) return fetch(input, init);
      const path = url.slice("https://lk.test".length);
      if (init?.method === "PUT") puts.push(path);
      const body =
        path === "/v1/orgs"
          ? { orgs: [{ slug: "acme" }] }
          : path === "/v1/orgs/acme/repos"
            ? { repos: [{ id: "r1", repo_key: key }] }
            : { ok: true, stored: true };
      return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
    };
    const inputs = { "cloud-token": "lk_ci_t", "cloud-api-url": "https://lk.test", mode: "check" };
    const push = (ref: string) => ({
      name: "push",
      payload: { ref, repository: { default_branch: "main" } },
    });
    const r = await action(gh, root, push("refs/heads/main"), inputs, { fetch: team });
    expect(r.code).toBe(0);
    expect(puts).toEqual(["/v1/repos/r1/surface"]);
    expect(r.log).toContainEqual(expect.stringMatching(/uploaded the repository's surface/));
    // Another branch moves no base other repositories compare with.
    await action(gh, root, push("refs/heads/feature"), inputs, { fetch: team });
    expect(puts).toHaveLength(1);
  });

  it("never fails the job on its own errors", async () => {
    const { gh, root } = await setup();
    const r = await action(gh, root, prEvent(gh, 2), { "fail-on": "sometimes" });
    expect(r.code).toBe(0);
    expect(r.log.join("\n")).toMatch(/::warning::Lanekeeper could not run/);
  });

  it("fails when a policy requires a combined check but none is configured", async () => {
    const { gh, root } = await setup();
    commitToBase(gh, {
      ".lanekeeper/policy.yml":
        "version: 1\nrules:\n  - id: combined-before-merge\n    ci: { requireCombinedCheck: true }\n",
    });
    // PR 6 is harmless, but with no build-command/test-command the policy can't be satisfied.
    const r = await action(gh, root, prEvent(gh, 6));
    expect(r.code).toBe(1);
    expect(r.log.join("\n")).toMatch(
      /::error::Repository policy \(combined-before-merge\) requires a combined check/,
    );
    // With a test command, the policy is satisfied and the job runs normally.
    const ok = await action(gh, root, prEvent(gh, 6), { "test-command": 'node -e "process.exit(0)"' });
    expect(ok.code).toBe(0);
  });

  it("judges a pull request by the base branch's config, not the one it brings", async () => {
    const { gh, root } = await setup({ quiet: true });
    // On pull_request, the workspace holds the pull request's code, including its .lanekeeper/config.yml.
    checkoutPull(gh, 7);
    const r = await action(gh, root, prEvent(gh, 7));
    expect(r.code).toBe(1);
    const body = gh.comments.get(7)![0]!.body;
    expect(body).toContain("Breaks with #1");
    expect(body).toContain(
      "This pull request changes `.lanekeeper/config.yml`; it was checked with the base branch's version",
    );
    expect(r.log).toContainEqual(expect.stringMatching(/^::notice::Lanekeeper: This pull request changes/));
  });

  it("never gives build commands the job's tokens, workspace or workflow-command files", async () => {
    const { gh, root } = await setup();
    const dump = join(root, "command-env.json");
    // Written with forward slashes, which Node takes on Windows too; the build also uses its temp dir.
    const script = `const fs = require('fs'), os = require('os'), path = require('path'); fs.writeFileSync(path.join(os.tmpdir(), 'probe'), ''); fs.writeFileSync('${dump.replaceAll("\\", "/")}', JSON.stringify({ env: process.env, cwd: process.cwd(), tmp: fs.realpathSync(os.tmpdir()) }))`;
    const r = await action(
      gh,
      root,
      prEvent(gh, 4),
      {
        "test-command": `node -e "${script}" && node check.js`,
        "cloud-token": "lk_ci_secret",
      },
      {
        env: {
          CI: "true",
          GITHUB_ENV: join(root, "env"),
          GITHUB_PATH: join(root, "path"),
          GITHUB_STATE: join(root, "state"),
          GITHUB_TOKEN: "ghs_secret",
          ACTIONS_RUNTIME_TOKEN: "runtime_secret",
          ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.example",
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "id_secret",
          ACTIONS_CACHE_URL: "https://cache.example",
          NODE_AUTH_TOKEN: "npm_secret",
        },
      },
    );
    // The combined check still runs and finds the pair.
    expect(gh.comments.get(4)![0]!.body).toContain("R10 COMBINED_FAILURE");
    expect(r.code).toBe(1);
    const seen = JSON.parse(readFileSync(dump, "utf8")) as {
      env: Record<string, string>;
      cwd: string;
      tmp: string;
    };
    const names = Object.keys(seen.env);
    for (const name of [
      "GITHUB_ENV",
      "GITHUB_PATH",
      "GITHUB_OUTPUT",
      "GITHUB_STATE",
      "GITHUB_STEP_SUMMARY",
      "GITHUB_WORKSPACE",
      "GITHUB_EVENT_PATH",
      "GITHUB_TOKEN",
      "NODE_AUTH_TOKEN",
      // Hosted runners keep GITHUB_ENV and the other workflow-command files under RUNNER_TEMP.
      "RUNNER_TEMP",
    ])
      expect(names).not.toContain(name);
    expect(names.filter((n) => n.startsWith("ACTIONS_") || n.startsWith("INPUT_"))).toEqual([]);
    expect(JSON.stringify(seen.env)).not.toMatch(/secret|test-token/);
    expect(seen.env).toMatchObject({ CI: "true", GITHUB_REPOSITORY: "acme/app" });
    expect(seen.env.PATH).toBeTruthy();
    // Their temp dir is their own, next to the throwaway clone, and is removed with it.
    expect(seen.env.TMPDIR).toBe(seen.env.TEMP);
    expect(seen.env.TMPDIR).toBe(seen.env.TMP);
    expect(dirname(seen.tmp)).toBe(dirname(seen.cwd));
    expect(Object.values(seen.env)).not.toContain(root);
    expect(existsSync(seen.tmp)).toBe(false);
    expect(relative(gh.workspace, seen.cwd).startsWith("..")).toBe(true);
  });

  it("sends nothing to a team server when cloud-api-url is empty, even with a cloud-token", async () => {
    const { gh, root } = await setup();
    const urls: string[] = [];
    const recording: typeof fetch = (input, init) => {
      urls.push(String(input instanceof Request ? input.url : input));
      return fetch(input, init);
    };
    const r = await action(gh, root, prEvent(gh, 6), { "cloud-token": "lk_ci_secret" }, { fetch: recording });
    expect(r.code).toBe(0);
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.filter((u) => !u.startsWith(gh.apiUrl))).toEqual([]);
    expect(r.log).toContainEqual(
      expect.stringMatching(/^::notice::Lanekeeper: cloud-token is set but cloud-api-url is empty/),
    );
  });

  it("says so when a fork's pull request can't check the organization policy", async () => {
    const { gh, root } = await setup();
    const r = await action(gh, root, prEvent(gh, 5), { "cloud-api-url": "http://127.0.0.1:9" });
    expect(gh.comments.get(5)![0]!.body).toContain(
      "This pull request comes from a fork, which gets no secrets: without `cloud-token` the organization policy was not checked",
    );
    expect(r.log).toContainEqual(
      expect.stringMatching(/^::notice::Lanekeeper: This pull request comes from a fork/),
    );
  });
});

describe("commandEnv", () => {
  it("passes what builds need and nothing that grants access", () => {
    const env = commandEnv({
      PATH: "/usr/bin",
      HOME: "/home/runner",
      CI: "true",
      LANG: "C.UTF-8",
      LC_ALL: "C",
      TMPDIR: "/tmp",
      RUNNER_OS: "Linux",
      RUNNER_TEMP: "/home/runner/work/_temp",
      NODE_OPTIONS: "--max-old-space-size=4096",
      PNPM_HOME: "/home/runner/setup-pnpm",
      JAVA_HOME_17_X64: "/opt/java",
      GITHUB_REPOSITORY: "acme/app",
      GITHUB_ENV: "/x/env",
      GITHUB_PATH: "/x/path",
      GITHUB_OUTPUT: "/x/out",
      GITHUB_STATE: "/x/state",
      GITHUB_STEP_SUMMARY: "/x/summary",
      GITHUB_WORKSPACE: "/home/runner/work/app/app",
      GITHUB_EVENT_PATH: "/x/event.json",
      GITHUB_TOKEN: "ghs_x",
      ACTIONS_RUNTIME_TOKEN: "x",
      ACTIONS_RUNTIME_URL: "https://x",
      ACTIONS_CACHE_URL: "https://x",
      ACTIONS_RESULTS_URL: "https://x",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://x",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "x",
      "INPUT_CLOUD-TOKEN": "x",
      INPUT_TOKEN: "x",
      NODE_AUTH_TOKEN: "x",
      NPM_CONFIG__AUTH: "x",
      npm_config_registry: "https://registry.npmjs.org/",
      PYTHON_KEY: "x",
      AWS_SECRET_ACCESS_KEY: "x",
      SOMETHING_ELSE: "x",
    });
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/runner",
      CI: "true",
      LANG: "C.UTF-8",
      LC_ALL: "C",
      TMPDIR: "/tmp",
      RUNNER_OS: "Linux",
      NODE_OPTIONS: "--max-old-space-size=4096",
      PNPM_HOME: "/home/runner/setup-pnpm",
      JAVA_HOME_17_X64: "/opt/java",
      GITHUB_REPOSITORY: "acme/app",
      npm_config_registry: "https://registry.npmjs.org/",
    });
  });
});
