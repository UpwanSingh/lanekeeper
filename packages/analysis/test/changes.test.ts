import { DEFAULT_CONFIG, type LaneChangeSet, LanekeeperConfigSchema } from "@lanekeeper/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Files, type FixtureRepo, makeRepo } from "../../../e2e/fixtures/make-repo.ts";
import {
  buildSymbolIndex,
  type ChangeContext,
  computeChangeSet,
  createChangeContext,
  includedPath,
  MemoryParseCache,
  projectEdit,
} from "../src/changes/index.ts";

let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) r.cleanup();
  repos = [];
});

const AUTH = `export interface User { id: string }

export function login(user: User): boolean {
  return user.id.length > 0;
}

export function logout(user: User): void {
  console.log("bye", user.id);
}
`;

async function setup(files: Files, config = DEFAULT_CONFIG) {
  const repo = makeRepo(files);
  repos.push(repo);
  const base = repo.git("rev-parse", "HEAD");
  const ctx = await createChangeContext(repo.dir, base, config);
  return { repo, base, ctx };
}

async function laneSet(
  ctx: ChangeContext,
  repo: FixtureRepo,
  name: string,
  files: Files,
  remove: string[] = [],
) {
  const wt = repo.addWorktree(name);
  wt.write(files);
  if (remove.length) wt.remove(...remove);
  const { changeSet } = await computeChangeSet(name, wt.dir, ctx);
  return { wt, cs: changeSet };
}

function change(cs: LaneChangeSet, symbolId: string) {
  return cs.symbolChanges.find((c) => c.symbolId === symbolId);
}

describe("symbol changes", () => {
  it("detects signature changes with arity and the new signature text", async () => {
    const { repo, ctx } = await setup({ "src/auth.ts": AUTH });
    const { cs } = await laneSet(ctx, repo, "a", {
      "src/auth.ts": AUTH.replace("login(user: User)", "login(user: User, opts: { remember: boolean })"),
    });
    expect(change(cs, "ts:src/auth.ts#login")).toMatchObject({
      changeType: "signature_changed",
      kind: "function",
      exported: true,
      arityBefore: { min: 1, max: 1 },
      arityAfter: { min: 2, max: 2 },
      signatureText: "function login(user: User, opts: { remember: boolean }): boolean",
    });
    expect(cs.symbolChanges).toHaveLength(1);
    expect(cs.files).toEqual([expect.objectContaining({ path: "src/auth.ts", status: "M" })]);
  });

  it("marks a shape change that only adds optional members as additive (R6 precision)", async () => {
    const TYPES = `export interface Options { res?: Response; message?: string }

export type Point = { x: number; y: number };

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, options: Options = {}) {
    super(options.message);
    this.status = status;
  }
}
`;
    const { repo, ctx } = await setup({ "src/types.ts": TYPES });
    const { cs } = await laneSet(ctx, repo, "a", {
      "src/types.ts": TYPES.replace("message?: string }", "message?: string; headers?: HeadersInit }")
        .replace("y: number };", "y: number; label?: string };")
        .replace("readonly status: number;", "readonly status: number;\n  readonly headers?: HeadersInit;"),
    });
    for (const id of ["ts:src/types.ts#Options", "ts:src/types.ts#Point", "ts:src/types.ts#HttpError"])
      expect(change(cs, id), id).toMatchObject({ changeType: "signature_changed", additive: true });
  });

  it("doesn't mark a shape change as additive when it adds a required member or changes an existing one", async () => {
    const TYPES = `export interface Options { res?: Response; message?: string }

export type Point = { x: number; y: number };

export class HttpError extends Error {
  constructor(status: number) {
    super(String(status));
  }
}
`;
    const { repo, ctx } = await setup({ "src/types.ts": TYPES });
    const { cs } = await laneSet(ctx, repo, "a", {
      "src/types.ts": TYPES.replace("message?: string }", "message?: string; headers: HeadersInit }")
        .replace("y: number };", "y: string };")
        .replace("constructor(status: number)", "constructor(status: number, cause: unknown)")
        .replace(
          "export class HttpError extends Error {",
          "export class HttpError extends Error {\n  retryable = false;",
        ),
    });
    for (const id of ["ts:src/types.ts#Options", "ts:src/types.ts#Point", "ts:src/types.ts#HttpError"])
      expect(change(cs, id)?.additive, id).not.toBe(true);
  });

  it("gives each changed file the hash of its new content, equal across lanes that end with the same file", async () => {
    const { repo, ctx } = await setup({ "src/auth.ts": AUTH });
    const edit = {
      "src/auth.ts": AUTH.replace("length > 0", "length > 1"),
      "src/new.ts": "export const n = 1;\n",
    };
    const a = await laneSet(ctx, repo, "a", edit);
    const b = await laneSet(ctx, repo, "b", edit);
    const c = await laneSet(ctx, repo, "c", { "src/auth.ts": AUTH.replace("length > 0", "length > 2") });
    const hash = (cs: LaneChangeSet, path: string) => cs.files.find((f) => f.path === path)?.contentHash;
    expect(hash(a.cs, "src/auth.ts")).toMatch(/^[0-9a-f]{40}$/);
    expect(hash(b.cs, "src/auth.ts")).toBe(hash(a.cs, "src/auth.ts"));
    expect(hash(b.cs, "src/new.ts")).toBe(hash(a.cs, "src/new.ts"));
    expect(hash(c.cs, "src/auth.ts")).not.toBe(hash(a.cs, "src/auth.ts"));
    // A projected edit (what the hook checks before writing) hashes the same way as the written file.
    const projected = await projectEdit(c.cs, c.wt.dir, ctx, {
      file: "src/auth.ts",
      edits: [{ oldString: "length > 2", newString: "length > 1" }],
    });
    expect(hash(projected, "src/auth.ts")).toBe(hash(a.cs, "src/auth.ts"));
  });

  it("detects body changes, additions and removals, including uncommitted and untracked work", async () => {
    const { repo, ctx } = await setup({ "src/auth.ts": AUTH });
    const { cs } = await laneSet(ctx, repo, "a", {
      "src/auth.ts": AUTH.replace("length > 0", "length > 1").replace(/export function logout[\s\S]*$/, ""),
      "src/new.ts": "export function fresh() { return 1; }\n",
    });
    expect(change(cs, "ts:src/auth.ts#login")?.changeType).toBe("body_changed");
    expect(change(cs, "ts:src/auth.ts#logout")?.changeType).toBe("removed");
    expect(change(cs, "ts:src/new.ts#fresh")?.changeType).toBe("added");
  });

  it("pairs a removed and an added symbol with the same body as a rename or move", async () => {
    const body =
      "export function login(user: User): boolean {\n  const ok = user.id.length > 0 && user.id !== 'guest';\n  return ok;\n}\n";
    const { repo, ctx } = await setup({
      "src/auth.ts": `import type { User } from "./types";\n${body}`,
      "src/types.ts": "export interface User { id: string }\n",
    });
    const renamed = await laneSet(ctx, repo, "a", {
      "src/auth.ts": `import type { User } from "./types";\n${body.replace("login", "signIn")}`,
    });
    expect(change(renamed.cs, "ts:src/auth.ts#login")).toMatchObject({
      changeType: "renamed",
      renamedTo: "ts:src/auth.ts#signIn",
    });
    expect(change(renamed.cs, "ts:src/auth.ts#signIn")).toBeUndefined();
    const moved = await laneSet(ctx, repo, "b", {
      "src/session.ts": `import type { User } from "./types";\n${body}`,
      "src/auth.ts": `import type { User } from "./types";\n`,
    });
    expect(change(moved.cs, "ts:src/auth.ts#login")).toMatchObject({
      changeType: "moved",
      renamedTo: "ts:src/session.ts#login",
    });
  });

  it("does not report symbols as removed when the new version has syntax errors", async () => {
    const { repo, ctx } = await setup({ "src/auth.ts": AUTH });
    const { cs } = await laneSet(ctx, repo, "a", {
      "src/auth.ts": AUTH.replace("return user.id.length > 0;", "return user.id.length > ("),
    });
    expect(cs.symbolChanges.filter((c) => c.changeType === "removed")).toEqual([]);
  });

  it("skips files matched by config ignore globs", async () => {
    const config = LanekeeperConfigSchema.parse({ ignore: ["src/gen/**"] });
    const { repo, ctx } = await setup({ "src/gen/api.ts": "export function a() {}\n" }, config);
    const { cs } = await laneSet(ctx, repo, "a", { "src/gen/api.ts": "export function a(x: number) {}\n" });
    expect(cs.symbolChanges).toEqual([]);
    expect(cs.files).toEqual([]);
  });
});

describe("references added", () => {
  const base = {
    "src/auth.ts": AUTH,
    "src/index.ts": 'export * from "./auth";\n',
    "src/app.ts":
      'import { login } from "./auth";\nimport type { User } from "./auth";\n\nexport function main(u: User) {\n  return login(u);\n}\n',
    "tsconfig.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } } // comment\n',
    "package.json": '{ "dependencies": { "react": "18.3.0" } }\n',
  };

  it("reports only new uses, resolved through imports", async () => {
    const { repo, ctx } = await setup(base);
    const { cs } = await laneSet(ctx, repo, "b", {
      "src/app.ts": `${base["src/app.ts"]}\nexport function second(u: User) {\n  return login(u) && login(u);\n}\n`,
    });
    const logins = cs.referencesAdded.filter((r) => r.resolved === "ts:src/auth.ts#login");
    expect(logins).toHaveLength(2);
    expect(logins[0]).toMatchObject({
      file: "src/app.ts",
      line: 9,
      confidence: 0.95,
      argCount: 1,
      usage: "call",
      fromSymbolId: "ts:src/app.ts#second",
    });
    expect(cs.referencesAdded.some((r) => r.line === 5)).toBe(false);
  });

  it("resolves barrels, path aliases, .js specifiers, namespaces and new files in the lane", async () => {
    const { repo, ctx } = await setup(base);
    const { cs } = await laneSet(ctx, repo, "b", {
      "src/feature.ts": `import { login } from "./index";
import { logout } from "@/auth";
import * as auth from "./auth.js";
import { helper } from "./helper";
import React from "react";

export function run(u: auth.User) {
  login(u);
  logout(u);
  auth.login(u);
  helper();
  React.createElement("div");
}
`,
      "src/helper.ts": "export function helper() {}\n",
    });
    const byLine = Object.fromEntries(
      cs.referencesAdded.map((r) => [`${r.line}:${r.targetName}`, r.resolved]),
    );
    expect(byLine["8:login"]).toBe("ts:src/auth.ts#login");
    expect(byLine["9:logout"]).toBe("ts:src/auth.ts#logout");
    expect(byLine["10:login"]).toBe("ts:src/auth.ts#login");
    expect(byLine["11:helper"]).toBe("ts:src/helper.ts#helper");
    expect(byLine["7:User"]).toBe("ts:src/auth.ts#User");
    // external packages are not tracked
    expect(cs.referencesAdded.some((r) => r.targetName === "createElement" || r.targetName === "React")).toBe(
      false,
    );
  });

  it("falls back to a unique name in the repo at 0.8 and marks ambiguous names 0.4", async () => {
    const { repo, ctx } = await setup({
      "lib/a.js": "function uniqueThing() {}\nfunction dup() {}\nmodule.exports = { uniqueThing, dup };\n",
      "lib/b.js": "function dup() {}\nmodule.exports = { dup };\n",
    });
    const { cs } = await laneSet(ctx, repo, "b", {
      "lib/c.js": "uniqueThing();\ndup();\nnothingAnywhere();\n",
    });
    expect(cs.referencesAdded.find((r) => r.targetName === "uniqueThing")).toMatchObject({
      resolved: "js:lib/a.js#uniqueThing",
      confidence: 0.8,
    });
    const dup = cs.referencesAdded.find((r) => r.targetName === "dup")!;
    expect(dup.resolved).toBeUndefined();
    expect(dup.confidence).toBe(0.4);
    expect(cs.referencesAdded.some((r) => r.targetName === "nothingAnywhere")).toBe(false);
  });

  it("resolves Python relative and absolute imports", async () => {
    const { repo, ctx } = await setup({
      "app/__init__.py": "",
      "app/auth.py": "def login(user):\n    return True\n",
      "app/views.py": "from .auth import login\n",
    });
    const { cs } = await laneSet(ctx, repo, "b", {
      "app/views.py":
        "from .auth import login\nimport app.auth as a\n\ndef view(u):\n    login(u)\n    return a.login(u)\n",
    });
    const resolved = cs.referencesAdded
      .filter((r) => r.resolved === "py:app/auth.py#login")
      .map((r) => r.line);
    expect(resolved).toEqual([5, 6]);
  });

  it("honours lanekeeper-ignore comments", async () => {
    const { repo, ctx } = await setup(base);
    const { cs } = await laneSet(ctx, repo, "b", {
      "src/app.ts": `${base["src/app.ts"]}\nexport function x(u: User) {\n  // lanekeeper-ignore R2\n  login(u);\n  login(u); // lanekeeper-ignore\n  return login(u);\n}\n`,
    });
    const logins = cs.referencesAdded.filter((r) => r.targetName === "login");
    expect(logins.map((r) => [r.line, r.suppressedRules])).toEqual([
      [10, ["R2"]],
      [11, ["*"]],
      [12, undefined],
    ]);
  });
});

describe("special changes", () => {
  it("reports migrations, dependency changes, lockfiles, env declarations and routes", async () => {
    const { repo, ctx } = await setup({
      "package.json": '{ "dependencies": { "react": "18.3.0", "zod": "3.0.0" } }\n',
      "pnpm-lock.yaml": "lockfileVersion: 9\n",
      ".env.example": "API_URL=http://localhost\n",
      "db/migrations/0041_init.sql": "CREATE TABLE users (id int);\n",
      "src/server.ts": 'app.get("/health", h);\n',
    });
    const { cs } = await laneSet(ctx, repo, "a", {
      "package.json": '{ "dependencies": { "react": "19.0.0", "left-pad": "1.0.0" } }\n',
      "pnpm-lock.yaml": "lockfileVersion: 9\n# changed\n",
      ".env.example": "API_URL=http://localhost\nSECRET_KEY=change-me\n",
      "db/migrations/0042_orders.sql": "ALTER TABLE users ADD COLUMN x int;\nCREATE TABLE orders (id int);\n",
      "src/server.ts":
        'app.get("/health", h);\napp.post("/users/:id", h);\nconst k = process.env.NEW_FLAG;\n',
    });
    expect(cs.special).toEqual(
      expect.arrayContaining([
        {
          kind: "dependency",
          file: "package.json",
          ecosystem: "npm",
          name: "react",
          before: "18.3.0",
          after: "19.0.0",
        },
        { kind: "dependency", file: "package.json", ecosystem: "npm", name: "left-pad", after: "1.0.0" },
        { kind: "dependency", file: "package.json", ecosystem: "npm", name: "zod", before: "3.0.0" },
        { kind: "lockfile", file: "pnpm-lock.yaml" },
        expect.objectContaining({
          kind: "env",
          file: ".env.example",
          name: "SECRET_KEY",
          valueHash: expect.any(String),
        }),
        {
          kind: "migration",
          file: "db/migrations/0042_orders.sql",
          dir: "db/migrations",
          seq: "0042",
          seqType: "number",
          tables: ["orders", "users"],
        },
        { kind: "route", file: "src/server.ts", method: "POST", path: "/users/:id" },
        { kind: "env", file: "src/server.ts", name: "NEW_FLAG" },
      ]),
    );
    expect(cs.special.filter((s) => s.kind === "env" && s.name === "API_URL")).toEqual([]);
    expect(cs.special.filter((s) => s.kind === "route" && s.path === "/health")).toEqual([]);
    expect(JSON.stringify(cs)).not.toContain("change-me");
  });
});

describe("caching and projection", () => {
  it("reuses the change set while the worktree is unchanged", async () => {
    const { repo, ctx } = await setup({ "src/auth.ts": AUTH });
    const wt = repo.addWorktree("a");
    wt.write({ "src/auth.ts": AUTH.replace("length > 0", "length > 2") });
    const first = await computeChangeSet("a", wt.dir, ctx);
    const second = await computeChangeSet("a", wt.dir, ctx);
    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect(second.changeSet).toEqual(first.changeSet);
    wt.write({ "src/auth.ts": AUTH.replace("length > 0", "length > 3") });
    expect((await computeChangeSet("a", wt.dir, ctx)).cached).toBe(false);
  });

  it("projects a pending edit without touching the worktree", async () => {
    const app = 'import { login } from "./auth";\n\nexport function main() {\n  return 1;\n}\n';
    const { repo, ctx } = await setup({ "src/auth.ts": AUTH, "src/app.ts": app });
    const wt = repo.addWorktree("b");
    const { changeSet } = await computeChangeSet("b", wt.dir, ctx);
    const projected = await projectEdit(changeSet, wt.dir, ctx, {
      file: `${wt.dir}/src/app.ts`,
      edits: [{ oldString: "return 1;", newString: "return login(u);" }],
    });
    expect(projected.referencesAdded).toEqual([
      expect.objectContaining({ resolved: "ts:src/auth.ts#login", line: 4, argCount: 1 }),
    ]);
    expect(projected.files).toEqual([
      {
        path: "src/app.ts",
        status: "M",
        hunks: [{ oldStart: 4, oldLines: 1, newStart: 4, newLines: 1 }],
        contentHash: expect.stringMatching(/^[0-9a-f]{40}$/),
      },
    ]);
    expect(change(projected, "ts:src/app.ts#main")?.changeType).toBe("body_changed");
    expect(wt.git("status", "--porcelain")).toBe("");
    const created = await projectEdit(changeSet, wt.dir, ctx, {
      file: "src/new.ts",
      content: "export function n() { return 1; }\n",
    });
    expect(change(created, "ts:src/new.ts#n")?.changeType).toBe("added");
    // The base version of a file the lane hadn't changed is read from git once and kept for the next edit.
    expect(ctx.laneCache.get("b")?.baseBlobs.has("src/app.ts")).toBe(true);
    expect(ctx.laneCache.get("b")?.baseBlobs.has("src/new.ts")).toBe(false);
  });

  it("subtracts base references lane-wide, so a call moved into the edited file isn't new", async () => {
    const withCall = 'import { login } from "./auth";\n\nexport function x(u) {\n  return login(u);\n}\n';
    const without = 'import { login } from "./auth";\n\nexport function x(u) {\n  return true;\n}\n';
    const other = 'import { login } from "./auth";\n\nexport function y(u) {\n  return true;\n}\n';
    const { repo, ctx } = await setup({ "src/auth.ts": AUTH, "src/x.ts": withCall, "src/y.ts": other });
    // The lane already took the call out of x.ts; the pending edit puts it into y.ts.
    const { wt, cs } = await laneSet(ctx, repo, "m", { "src/x.ts": without });
    const moved = other.replace("return true;", "return login(u);");
    const projected = await projectEdit(cs, wt.dir, ctx, { file: "src/y.ts", content: moved });
    expect(projected.referencesAdded.filter((r) => r.resolved === "ts:src/auth.ts#login")).toEqual([]);
    // ...as the full computation sees it once the edit lands.
    wt.write({ "src/y.ts": moved });
    const full = (await computeChangeSet("m", wt.dir, ctx)).changeSet;
    expect(full.referencesAdded).toEqual(projected.referencesAdded);
  });

  it("reads each file from the parse cache once when rebuilding the base index", async () => {
    const { repo, base } = await setup({
      "src/auth.ts": AUTH,
      "src/a.ts": "export const a = 1;\n",
      "README.md": "x\n",
    });
    const cache = new MemoryParseCache();
    let gets = 0;
    const counting = {
      get: (path: string, key: string) => {
        gets++;
        return cache.get(path, key);
      },
      set: (path: string, key: string, parsed: Parameters<MemoryParseCache["set"]>[2]) =>
        cache.set(path, key, parsed),
    };
    await buildSymbolIndex(repo.dir, base, counting);
    gets = 0;
    const warm = await buildSymbolIndex(repo.dir, base, counting);
    expect(gets).toBe(2); // the two analyzable files, once each
    expect(warm.lookupName("login")).toEqual(["ts:src/auth.ts#login"]);
  });

  it("caches a projected file's parse under the blob id git gives the written file", async () => {
    // The refresh after the write looks the file up by its git blob id: the pre-edit parse must be found there.
    const { repo, ctx } = await setup({ "src/auth.ts": AUTH });
    const wt = repo.addWorktree("p");
    const { changeSet } = await computeChangeSet("p", wt.dir, ctx);
    const content = "export function n(a: number) {\n  return a + 1;\n}\n";
    await projectEdit(changeSet, wt.dir, ctx, { file: "src/n.ts", content });
    wt.write({ "src/n.ts": content });
    const oid = wt.git("hash-object", "src/n.ts");
    expect(ctx.parseCache.get("src/n.ts", oid)?.symbols.map((sym) => sym.name)).toEqual(["n"]);
  });
});

describe("review regressions", () => {
  it("still reports lockfile changes when the lockfile is too large to parse", async () => {
    const big = `lockfileVersion: 9\n${"# padding line\n".repeat(80_000)}`;
    const { repo, ctx } = await setup({ "pnpm-lock.yaml": big });
    const { cs } = await laneSet(ctx, repo, "a", { "pnpm-lock.yaml": `${big}# changed\n` });
    expect(cs.special).toEqual([{ kind: "lockfile", file: "pnpm-lock.yaml" }]);
  });

  it("does not report existing calls as new when their function is renamed", async () => {
    const util = "export function query(sql: string) {\n  return sql;\n}\n";
    const user =
      'import { query } from "./db";\n\nexport function loadUser(id: string) {\n  const rows = query(`select ${id}`);\n  return rows;\n}\n';
    const { repo, ctx } = await setup({ "src/db.ts": util, "src/user.ts": user });
    const { cs } = await laneSet(ctx, repo, "a", { "src/user.ts": user.replace("loadUser", "fetchUser") });
    expect(cs.referencesAdded).toEqual([]);
    expect(change(cs, "ts:src/user.ts#loadUser")).toMatchObject({
      changeType: "renamed",
      renamedTo: "ts:src/user.ts#fetchUser",
    });
  });

  it("attaches rule-scoped suppressions instead of dropping the change", async () => {
    const { repo, ctx } = await setup({ "src/auth.ts": AUTH });
    const { cs } = await laneSet(ctx, repo, "a", {
      "src/auth.ts": AUTH.replace(
        "export function login(user: User)",
        "// lanekeeper-ignore R2\nexport function login(user: User, extra: number)",
      ),
    });
    expect(change(cs, "ts:src/auth.ts#login")).toMatchObject({
      changeType: "signature_changed",
      suppressedRules: ["R2"],
    });
  });

  it("does not guess targets for bare names in ES modules", async () => {
    const { repo, ctx } = await setup({ "src/a.ts": "export function onlyHere() {}\n" });
    const { cs } = await laneSet(ctx, repo, "b", {
      "src/b.ts": 'import { x } from "./x";\nexport function go() {\n  onlyHere();\n}\n',
    });
    expect(cs.referencesAdded.some((r) => r.targetName === "onlyHere")).toBe(false);
  });

  it("projects with the same view of the lane as the full computation", async () => {
    const main = "export function main() {\n  return 1;\n}\n";
    const { repo, ctx } = await setup({ "src/main.ts": main });
    const wt = repo.addWorktree("b");
    wt.write({ "src/util.ts": "export function helper() {\n  return 2;\n}\n" });
    const { changeSet } = await computeChangeSet("b", wt.dir, ctx);
    const projected = await projectEdit(changeSet, wt.dir, ctx, {
      file: "src/main.ts",
      content: 'import { helper } from "./util";\nexport function main() {\n  return helper();\n}\n',
    });
    expect(projected.referencesAdded).toEqual([
      expect.objectContaining({ resolved: "ts:src/util.ts#helper" }),
    ]);
  });

  it("keeps a cross-file move when the destination file is edited again", async () => {
    const body =
      "export function login(id: string) {\n  const ok = id.length > 0 && id !== 'guest' && id !== 'root';\n  return ok;\n}\n";
    const { repo, ctx } = await setup({ "src/auth.ts": body, "src/session.ts": "export const s = 1;\n" });
    const wt = repo.addWorktree("b");
    wt.write({ "src/auth.ts": "", "src/session.ts": `export const s = 1;\n${body}` });
    const { changeSet } = await computeChangeSet("b", wt.dir, ctx);
    expect(change(changeSet, "ts:src/auth.ts#login")?.changeType).toBe("moved");
    const projected = await projectEdit(changeSet, wt.dir, ctx, {
      file: "src/session.ts",
      edits: [{ oldString: "s = 1", newString: "s = 2" }],
    });
    expect(change(projected, "ts:src/auth.ts#login")).toMatchObject({
      changeType: "moved",
      renamedTo: "ts:src/session.ts#login",
    });
    expect(change(projected, "ts:src/session.ts#login")).toBeUndefined();
    const fromSource = await projectEdit(changeSet, wt.dir, ctx, {
      file: "src/auth.ts",
      content: "// empty\n",
    });
    expect(change(fromSource, "ts:src/auth.ts#login")).toMatchObject({
      changeType: "moved",
      renamedTo: "ts:src/session.ts#login",
    });
  });
});

describe("Python submodule imports", () => {
  it("resolves module attributes imported with from-package-import-module", async () => {
    const { repo, ctx } = await setup({
      "app/__init__.py": "",
      "app/dates.py": "def parse_day(s):\n    return s\n",
    });
    const { cs } = await laneSet(ctx, repo, "b", {
      "app/report.py":
        "from app import dates\nfrom . import dates as d2\n\ndef run(x):\n    dates.parse_day(x)\n    return d2.parse_day(x)\n",
    });
    expect(
      cs.referencesAdded.filter((r) => r.resolved === "py:app/dates.py#parse_day").map((r) => r.line),
    ).toEqual([5, 6]);
  });

  it("carries keyword names into references", async () => {
    const { repo, ctx } = await setup({
      "app/__init__.py": "",
      "app/sms.py": "def send_sms(phone_number, body):\n    pass\n",
    });
    const { cs } = await laneSet(ctx, repo, "b", {
      "app/x.py": "from app.sms import send_sms\n\nsend_sms(phone_number='1', body='hi')\n",
    });
    expect(cs.referencesAdded[0]).toMatchObject({
      resolved: "py:app/sms.py#send_sms",
      argCount: 2,
      keywords: ["phone_number", "body"],
    });
  });
});

describe("realistic-corpus regressions", () => {
  it("resolves absolute Python imports when the package lives below the repo root", async () => {
    const { repo, ctx } = await setup({
      "backend/app/__init__.py": "",
      "backend/app/crud.py": "def create_user(*, session, user_create):\n    pass\n",
    });
    const { cs } = await laneSet(ctx, repo, "b", {
      "backend/app/seed.py":
        "from app import crud\nfrom app.crud import create_user\n\ncrud.create_user(session=1, user_create=2)\ncreate_user(session=1, user_create=2)\n",
    });
    expect(
      cs.referencesAdded
        .filter((r) => r.resolved === "py:backend/app/crud.py#create_user")
        .map((r) => r.line),
    ).toEqual([4, 5]);
  });

  it("does not report a symbol as removed when its old module re-imports it", async () => {
    const utils =
      "def unquote(v):\n    return v.strip('\"').replace('x', 'y').lower()\n\ndef other():\n    return 1\n";
    const { repo, ctx } = await setup({
      "pkg/__init__.py": "",
      "pkg/utils.py": utils,
      "pkg/_internal.py": "",
    });
    const { cs } = await laneSet(ctx, repo, "a", {
      "pkg/_internal.py": "def unquote(v):\n    return v.strip('\"').replace('x', 'y').lower()\n",
      "pkg/utils.py": "from ._internal import unquote\n\ndef other():\n    return 1\n",
    });
    // Still a change in place (another lane editing unquote in utils.py overlaps it), but not a removal.
    expect(
      cs.symbolChanges.filter((c) => c.symbolId === "py:pkg/utils.py#unquote").map((c) => c.changeType),
    ).toEqual(["body_changed"]);
  });

  it("gives classes the arity and keywords of their constructor", async () => {
    const { repo, ctx } = await setup({
      "m.py":
        "class Err(Exception):\n    def __init__(self, *, argument_name: str, default):\n        self.argument_name = argument_name\n",
    });
    const { cs } = await laneSet(ctx, repo, "a", {
      "m.py":
        "class Err(Exception):\n    def __init__(self, *, param_name: str, default):\n        self.param_name = param_name\n",
    });
    expect(cs.symbolChanges.find((c) => c.symbolId === "py:m.py#Err")?.arityAfter).toEqual({
      min: 2,
      max: 2,
      keywords: ["param_name", "default"],
      requiredKeywords: ["param_name", "default"],
    });
  });
});

describe("includedPath", () => {
  it("leaves out configured ignores and paths the analyzer always skips", () => {
    const config = LanekeeperConfigSchema.parse({ ignore: ["generated/**"] });
    expect(includedPath(config, "src/app.ts")).toBe(true);
    expect(includedPath(config, "generated/out.txt")).toBe(false);
    expect(includedPath(config, "dist/app.min.js")).toBe(false);
    expect(includedPath(DEFAULT_CONFIG, "generated/out.txt")).toBe(true);
  });
});
