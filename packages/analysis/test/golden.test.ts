// End-to-end golden tests: real git worktrees → change model → rules engine, one scenario per rule.
import { type Claim, type Clash, DEFAULT_CONFIG } from "@lanekeeper/protocol";
import { detectClashes, pairKey, planMerge, rulesConfigFrom } from "@lanekeeper/rules";
import { afterEach, describe, expect, it } from "vitest";
import { type Files, type FixtureRepo, makeRepo } from "../../../e2e/fixtures/make-repo.ts";
import { computeChangeSet, createChangeContext, mergeTree, snapshotWorktree } from "../src/index.ts";

let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) r.cleanup();
  repos = [];
});

const BASE: Files = {
  "src/auth.ts": `export interface User { id: string; name: string }

export function login(user: User): boolean {
  return user.id.length > 0;
}

export function formatDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}
`,
  "src/app.ts": `import { login, type User } from "./auth";

export function main(u: User): boolean {
  return login(u);
}
`,
  "src/auth/session.ts": "export function touch() {\n  return 1;\n}\n",
  "package.json": '{ "dependencies": { "react": "18.3.0" } }\n',
  "db/migrations/0041_init.sql": "CREATE TABLE users (id int);\n",
  "src/server.ts": 'app.get("/health", health);\n',
  "README.md": "# app\n\nline 3\nline 4\nline 5\n",
};

async function scenario(
  a: Files,
  b: Files,
  opts: { claims?: Claim[]; mergeTree?: boolean } = {},
): Promise<Clash[]> {
  const repo = makeRepo(BASE);
  repos.push(repo);
  const ctx = await createChangeContext(repo.dir, repo.git("rev-parse", "HEAD"), DEFAULT_CONFIG);
  const wa = repo.addWorktree("moscow");
  const wb = repo.addWorktree("berlin");
  wa.write(a);
  wb.write(b);
  const [ca, cb] = await Promise.all([
    computeChangeSet("A", wa.dir, ctx),
    computeChangeSet("B", wb.dir, ctx),
  ]);
  let mergeConflicts: Map<string, string[]> | undefined;
  if (opts.mergeTree) {
    const [sa, sb] = await Promise.all([snapshotWorktree(wa.dir), snapshotWorktree(wb.dir)]);
    const merged = await mergeTree(repo.dir, sa.commit, sb.commit);
    mergeConflicts = new Map([[pairKey("A", "B"), merged.conflictedPaths]]);
  }
  return detectClashes([ca.changeSet, cb.changeSet], opts.claims ?? [], rulesConfigFrom(DEFAULT_CONFIG), {
    lanes: [
      { id: "A", label: "moscow" },
      { id: "B", label: "berlin" },
    ],
    ...(mergeConflicts ? { mergeConflicts } : {}),
  });
}

const rules = (clashes: Clash[]) => clashes.map((c) => `${c.rule}:${c.severity}`);

describe("golden scenarios", () => {
  it("R1: both lanes rewrite the same function body", async () => {
    const clashes = await scenario(
      { "src/auth.ts": BASE["src/auth.ts"]!.replace("length > 0", "length > 1") },
      { "src/auth.ts": BASE["src/auth.ts"]!.replace("length > 0", "trim() !== ''") },
    );
    expect(rules(clashes)).toContain("R1:warn");
    expect(clashes.find((c) => c.rule === "R1")?.symbols).toEqual(["ts:src/auth.ts#login"]);
  });

  it("R2: lane A adds a required parameter, lane B adds a call with the old form", async () => {
    const clashes = await scenario(
      {
        "src/auth.ts": BASE["src/auth.ts"]!.replace(
          "login(user: User)",
          "login(user: User, opts: { remember: boolean })",
        ),
      },
      {
        "src/report.ts":
          'import { login } from "./auth";\n\nexport function check(u: { id: string; name: string }) {\n  return login(u);\n}\n',
      },
    );
    const c = clashes.find((x) => x.rule === "R2")!;
    expect(c).toMatchObject({ severity: "high", lanes: ["A", "B"] });
    expect(c.summary).toContain("login");
    expect(c.suggestion).toContain("src/report.ts:4");
    expect(c.detail).toContain("opts: { remember: boolean }");
    expect(
      planMerge(
        [
          { id: "A", size: 1, createdAt: "1" },
          { id: "B", size: 1, createdAt: "2" },
        ],
        clashes,
      ).order,
    ).toEqual(["A", "B"]);
  });

  it("R2 stays quiet for an optional parameter that existing-style calls still fit (warn only)", async () => {
    const clashes = await scenario(
      {
        "src/auth.ts": BASE["src/auth.ts"]!.replace(
          "login(user: User)",
          "login(user: User, opts?: { remember: boolean })",
        ),
      },
      {
        "src/report.ts":
          'import { login } from "./auth";\n\nexport function check(u: { id: string; name: string }) {\n  return login(u);\n}\n',
      },
    );
    expect(rules(clashes)).toEqual(["R2:warn"]);
  });

  it("R3: lane A deletes formatDate, lane B starts using it", async () => {
    const clashes = await scenario(
      { "src/auth.ts": BASE["src/auth.ts"]!.replace(/export function formatDate[\s\S]*$/, "") },
      {
        "src/dates.ts":
          'import { formatDate } from "./auth";\n\nexport const today = () => formatDate(new Date());\n',
      },
    );
    expect(clashes.find((c) => c.rule === "R3")).toMatchObject({
      severity: "high",
      symbols: ["ts:src/auth.ts#formatDate"],
    });
  });

  it("R4: both lanes edit the same lines of a non-code file, confirmed by merge-tree", async () => {
    const pre = await scenario(
      { "README.md": "# app\n\nLINE 3 A\nline 4\nline 5\n" },
      { "README.md": "# app\n\nLINE 3 B\nline 4\nline 5\n" },
    );
    expect(rules(pre)).toEqual(["R4:warn"]);
    const confirmed = await scenario(
      { "README.md": "# app\n\nLINE 3 A\nline 4\nline 5\n" },
      { "README.md": "# app\n\nLINE 3 B\nline 4\nline 5\n" },
      { mergeTree: true },
    );
    expect(rules(confirmed)).toEqual(["R4:high"]);
    const clean = await scenario(
      { "README.md": "# app A\n\nline 3\nline 4\nline 5\n" },
      { "README.md": "# app\n\nline 3\nline 4\nline 5 B\n" },
      { mergeTree: true },
    );
    expect(clean).toEqual([]);
  });

  it("R5: lane B edits inside lane A's exclusive claim", async () => {
    const claim: Claim = {
      id: "c1",
      laneId: "A",
      target: { type: "path", glob: "src/auth/**" },
      intent: "move sessions to redis",
      mode: "exclusive",
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };
    const clashes = await scenario(
      {},
      { "src/auth/session.ts": "export function touch() {\n  return 2;\n}\n" },
      { claims: [claim] },
    );
    expect(clashes.find((c) => c.rule === "R5")).toMatchObject({ severity: "high", lanes: ["A", "B"] });
  });

  it("R6: lane A changes the User interface, lane B starts using it", async () => {
    const clashes = await scenario(
      { "src/auth.ts": BASE["src/auth.ts"]!.replace("name: string }", "displayName: string }") },
      {
        "src/profile.ts":
          'import type { User } from "./auth";\n\nexport function label(u: User) {\n  return u.id;\n}\n',
      },
    );
    expect(clashes.find((c) => c.rule === "R6")).toMatchObject({
      severity: "warn",
      symbols: ["ts:src/auth.ts#User"],
    });
  });

  it("R7: both lanes add migration 0042", async () => {
    const clashes = await scenario(
      { "db/migrations/0042_orders.sql": "CREATE TABLE orders (id int);\n" },
      { "db/migrations/0042_invoices.sql": "CREATE TABLE invoices (id int);\n" },
    );
    expect(rules(clashes)).toContain("R7:high");
  });

  it("R8: both lanes move react to different versions", async () => {
    const clashes = await scenario(
      { "package.json": '{ "dependencies": { "react": "19.0.0" } }\n' },
      { "package.json": '{ "dependencies": { "react": "18.3.1" } }\n' },
    );
    expect(clashes.find((c) => c.rule === "R8")?.summary).toContain("19.0.0");
  });

  it("R9: both lanes add GET /users/:id", async () => {
    const clashes = await scenario(
      { "src/server.ts": 'app.get("/health", health);\napp.get("/users/:id", getUser);\n' },
      { "src/users.ts": 'router.get("/users/:userId", showUser);\n' },
    );
    expect(rules(clashes)).toContain("R9:warn");
  });

  it("no clash for independent work", async () => {
    const clashes = await scenario(
      { "src/auth.ts": BASE["src/auth.ts"]!.replace("slice(0, 10)", "slice(0, 7)") },
      { "src/other.ts": "export function unrelated(n: number) {\n  return n * 2;\n}\n" },
    );
    expect(clashes).toEqual([]);
  });
});
