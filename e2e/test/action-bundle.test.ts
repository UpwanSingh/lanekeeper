// The bundled Action (packages/action/dist/index.js) run the way the Actions runner runs it: `node` on the
// bundle with INPUT_* and GITHUB_* variables, against a GitHub-like fixture and a fake REST API.
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { githubFixture } from "../fixtures/github.ts";
import { makeRepo } from "../fixtures/make-repo.ts";

const BUNDLE = fileURLToPath(new URL("../../packages/action/dist/index.js", import.meta.url));
const AUTH = "export function login(user: string): boolean {\n  return user.length > 0;\n}\n";

const cleanups: (() => unknown)[] = [];
afterAll(async () => {
  for (const c of cleanups.reverse()) await c();
});

function node(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));
    child.on("close", (code) => resolve({ code, out }));
  });
}

describe("bundled Action", () => {
  it("checks a pull request from dist/index.js alone", async () => {
    const repo = makeRepo({ "src/auth.ts": AUTH });
    cleanups.push(() => repo.cleanup());
    const a = repo.addWorktree("remember-me");
    a.write({ "src/auth.ts": AUTH.replace("login(user: string)", "login(user: string, remember: boolean)") });
    a.commit("remember");
    const b = repo.addWorktree("report");
    b.write({ "src/report.ts": 'import { login } from "./auth";\nexport const r = () => login("x");\n' });
    b.commit("report");
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "lk-bundle-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const gh = await githubFixture(
      repo,
      [
        { number: 1, title: "Remember me", branch: "remember-me" },
        { number: 2, title: "Report", branch: "report" },
      ],
      root,
    );
    cleanups.push(() => gh.close());
    const event = join(root, "event.json");
    writeFileSync(event, JSON.stringify({ pull_request: gh.pull(2) }));
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: process.env.HOME };
    Object.assign(env, {
      GITHUB_REPOSITORY: gh.repository,
      GITHUB_API_URL: gh.apiUrl,
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: event,
      GITHUB_WORKSPACE: gh.workspace,
      RUNNER_TEMP: root,
      INPUT_TOKEN: "test-token",
      INPUT_MODE: "both",
      "INPUT_FAIL-ON": "high",
    });
    const r = await node([BUNDLE], env);
    expect(r.code, r.out).toBe(1);
    expect(gh.comments.get(2)?.[0]?.body).toMatch(/Breaks with #1[\s\S]*R2 SIGNATURE_BREAK/);
    expect(gh.checkRuns[0]?.body).toMatchObject({ conclusion: "failure" });
  });
});
