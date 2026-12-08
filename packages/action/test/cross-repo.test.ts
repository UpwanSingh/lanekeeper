// R11 on a pull request (ADR 0037): the pull request's change against the org's other repositories that use what this
// repository builds, read from the team server; the comment names them, and the check goes on without it on any problem.
import { createChangeContext } from "@lanekeeper/analysis";
import { DEFAULT_CONFIG, type LaneChangeSet } from "@lanekeeper/protocol";
import { repoIdFromRemote } from "@lanekeeper/protocol/ids";
import { afterAll, describe, expect, it } from "vitest";
import { makeRepo } from "../../../e2e/fixtures/make-repo.ts";
import type { Analysis } from "../src/analyze.ts";
import type { Pull } from "../src/inputs.ts";
import { commentBody, verdictOf } from "../src/report.ts";
import { withCrossRepo } from "../src/run.ts";

const NOW = "2026-12-08T12:00:00.000Z";
const remote = "https://github.com/acme/auth";
const LOGIN = "ts:src/index.ts#login";
const pull: Pull = {
  number: 7,
  title: "login takes a code",
  draft: false,
  createdAt: NOW,
  author: "sam",
  headSha: "c".repeat(40),
  headRef: "login-code",
  baseRef: "main",
  sameRepo: true,
  labels: [],
};

const repo = makeRepo({
  "package.json": JSON.stringify({ name: "@acme/auth", version: "2.1.0", main: "src/index.ts" }),
  "src/index.ts": "export function login(user: string) {\n  return user;\n}\n",
});
afterAll(() => repo.cleanup());
const base = repo.git("rev-parse", "HEAD").trim();

/** The pull request removes login (the change model's view of it). */
const changeSet: LaneChangeSet = {
  laneId: "pr-7",
  baseCommit: base,
  computedAt: NOW,
  files: [{ path: "src/index.ts", status: "M", hunks: [] }],
  symbolChanges: [
    { laneId: "pr-7", symbolId: LOGIN, kind: "function", changeType: "removed", exported: true },
  ],
  referencesAdded: [],
  special: [],
};
const analysis: Analysis = {
  clashes: [],
  plan: { order: [], edges: [], cycles: [], notes: [] },
  changeSets: [changeSet],
  labels: { "pr-7": "#7" },
  combined: [],
};

function team(consumers: { status?: number; body: unknown }) {
  const seen: string[] = [];
  const f = (async (url: string | URL) => {
    const path = String(url).replace("https://lk.test", "");
    seen.push(path);
    const r =
      path === "/v1/orgs"
        ? { body: { orgs: [{ slug: "acme" }] } }
        : path === "/v1/orgs/acme/repos"
          ? { body: { repos: [{ id: "r-auth", repo_key: repoIdFromRemote(remote) }] } }
          : path === "/v1/repos/r-auth/consumers"
            ? consumers
            : { status: 404, body: {} };
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  }) as unknown as typeof fetch;
  return { f, seen };
}
const web = {
  consumers: [
    {
      repoId: "r-web",
      displayName: "acme/web",
      baseCommittedAt: "2026-12-03T09:00:00.000Z",
      uses: [
        {
          package: "@acme/auth",
          entry: ".",
          symbol: "login",
          usage: "call",
          argCounts: { min: 1, max: 1 },
          count: 3,
          paths: ["src/session.ts"],
        },
      ],
    },
  ],
};

const run = async (f: typeof fetch, out: string[], hashed = false) => {
  const cfg = { ...DEFAULT_CONFIG, sync: { ...DEFAULT_CONFIG.sync, hashedSymbols: hashed } };
  const context = await createChangeContext(repo.dir, base, cfg);
  return withCrossRepo(analysis, pull, cfg, context, NOW, {
    apiBase: "https://lk.test",
    token: "lk_ci",
    remote,
    fetch: f,
    write: (l) => out.push(l),
  });
};

describe("R11 on a pull request", () => {
  it("adds a clash for each repository the change breaks, and the comment names it", async () => {
    const { f } = team({ body: web });
    const a = await run(f, []);
    const r11 = a.clashes.filter((c) => c.rule === "R11");
    expect(r11).toHaveLength(1);
    expect(r11[0]).toMatchObject({ severity: "high", lanes: ["pr-7", "repo:r-web"], symbols: [LOGIN] });
    expect(a.labels["repo:r-web"]).toBe("acme/web");
    expect(verdictOf(a)).toBe("breaks");
    const body = commentBody(a, pull, 0);
    expect(body).toContain("acme/web");
    expect(body).not.toContain("repo:r-web");
  });

  it("goes on without R11 when the server refuses, says why, and changes nothing", async () => {
    const { f } = team({
      status: 403,
      body: {
        error: {
          code: "plan_required",
          message: "Clashes across repositories need the Team plan.",
          plan: "team",
        },
      },
    });
    const out: string[] = [];
    expect(await run(f, out)).toEqual(analysis);
    expect(out.join("\n")).toMatch(
      /::notice::.*imports returned 403: Clashes across repositories need the Team plan\./,
    );
  });

  it("leaves R11 to machines in hashed sync, without asking the server", async () => {
    const { f, seen } = team({ body: web });
    expect(await run(f, [], true)).toEqual(analysis);
    expect(seen).toEqual([]);
  });

  it("adds nothing when no other repository uses what this one builds", async () => {
    const { f } = team({ body: { consumers: [] } });
    expect(await run(f, [])).toEqual(analysis);
  });
});
