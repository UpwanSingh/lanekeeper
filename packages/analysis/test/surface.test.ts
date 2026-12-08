// A repository's surface across repositories (ADR 0037): the packages it builds and their public symbols (entry
// points only, re-exports followed, nothing guessed), and its uses of declared packages from elsewhere.
import { DEFAULT_CONFIG } from "@lanekeeper/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type FixtureRepo, makeRepo } from "../../../e2e/fixtures/make-repo.ts";
import { createChangeContext } from "../src/changes/index.ts";
import { npmPackage, pythonPackage, repoSurface, splitSpecifier } from "../src/surface/index.ts";

let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) r.cleanup();
  repos = [];
});

async function surfaceOf(files: Record<string, string>) {
  const repo = makeRepo(files);
  repos.push(repo);
  return repoSurface(await createChangeContext(repo.dir, repo.git("rev-parse", "HEAD"), DEFAULT_CONFIG));
}

const has = (...paths: string[]) => {
  const set = new Set(paths);
  return (p: string) => set.has(p);
};

describe("npmPackage", () => {
  it("reads exports subpaths and conditions, source first, and skips wildcard subpaths", () => {
    const pkg = npmPackage(
      "packages/auth/package.json",
      JSON.stringify({
        name: "@acme/auth",
        version: "2.1.0",
        exports: {
          ".": { types: "./src/index.ts", import: "./dist/index.js" },
          "./server": "./src/server.ts",
          "./utils/*": "./src/utils/*.ts",
        },
      }),
      has("packages/auth/src/index.ts", "packages/auth/src/server.ts"),
      null,
    );
    expect(pkg).toEqual({
      name: "@acme/auth",
      language: "ts",
      version: "2.1.0",
      manifest: "packages/auth/package.json",
      entries: [
        { entry: ".", file: "packages/auth/src/index.ts" },
        { entry: "./server", file: "packages/auth/src/server.ts" },
      ],
    });
  });

  it("maps a build output back to its source through outDir and rootDir, and drops what it can't map", () => {
    const manifest = JSON.stringify({
      name: "lib",
      exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" }, "./gone": "./dist/gone.js" },
    });
    const pkg = npmPackage("package.json", manifest, has("src/index.ts"), { outDir: "dist", rootDir: "src" });
    expect(pkg?.entries).toEqual([{ entry: ".", file: "src/index.ts" }]);
    // Without the tsconfig mapping, a dist-only package has no entry it can read: no package.
    expect(npmPackage("package.json", manifest, has("src/index.ts"), null)).toBeNull();
  });

  it("falls back to source/types/module/main without exports, and ignores private or nameless manifests", () => {
    expect(
      npmPackage("package.json", JSON.stringify({ name: "x", main: "index.js" }), has("index.js"), null)
        ?.entries,
    ).toEqual([{ entry: ".", file: "index.js" }]);
    expect(
      npmPackage(
        "package.json",
        JSON.stringify({ name: "x", private: true, main: "index.js" }),
        has("index.js"),
        null,
      ),
    ).toBeNull();
    expect(
      npmPackage("package.json", JSON.stringify({ main: "index.js" }), has("index.js"), null),
    ).toBeNull();
    expect(
      npmPackage("package.json", JSON.stringify({ name: "x", exports: "../outside.js" }), () => true, null),
    ).toBeNull();
  });
});

describe("pythonPackage", () => {
  it("uses the import name and finds the package flat or under src/", () => {
    const toml = '[project]\nname = "Acme-Auth.Core"\nversion = "1.4.0"\n';
    expect(pythonPackage("pyproject.toml", toml, has("acme_auth_core/__init__.py"))).toEqual({
      name: "acme_auth_core",
      language: "py",
      version: "1.4.0",
      manifest: "pyproject.toml",
      entries: [{ entry: ".", file: "acme_auth_core/__init__.py" }],
    });
    expect(
      pythonPackage("svc/pyproject.toml", toml, has("svc/src/acme_auth_core/__init__.py"))?.entries,
    ).toEqual([{ entry: ".", file: "svc/src/acme_auth_core/__init__.py" }]);
    expect(pythonPackage("pyproject.toml", toml, has("other/__init__.py"))).toBeNull();
    expect(pythonPackage("pyproject.toml", "[tool.x]\na = 1\n", () => true)).toBeNull();
  });
});

describe("splitSpecifier", () => {
  it("splits scoped, plain and Python specifiers into package and entry", () => {
    expect(splitSpecifier("@acme/auth", false)).toEqual(["@acme/auth", "."]);
    expect(splitSpecifier("@acme/auth/server/x", false)).toEqual(["@acme/auth", "./server/x"]);
    expect(splitSpecifier("lodash/fp", false)).toEqual(["lodash", "./fp"]);
    expect(splitSpecifier("./local", false)).toBeNull();
    expect(splitSpecifier("node:fs", false)).toBeNull();
    expect(splitSpecifier("@acme", false)).toBeNull();
    expect(splitSpecifier("acme_auth.client.http", true)).toEqual(["acme_auth", "./client/http"]);
    expect(splitSpecifier(".models", true)).toBeNull();
  });
});

describe("repoSurface", () => {
  it("publishes a TypeScript package's public symbols and the repository's uses of declared packages", async () => {
    const s = await surfaceOf({
      "package.json": JSON.stringify({
        name: "@acme/auth",
        version: "2.1.0",
        exports: { ".": "./src/index.ts" },
        dependencies: { "@acme/billing": "^3.0.0", "@acme/auth": "workspace:*" },
      }),
      "src/index.ts":
        'export { login } from "./login";\nexport * from "./client";\nexport { pad } from "left-pad";\n',
      "src/login.ts": "export function login(user: string): boolean {\n  return user.length > 0;\n}\n",
      "src/client.ts": "export class Client {\n  connect(): void {}\n}\n",
      "src/internal.ts": "export function secret(): number {\n  return 1;\n}\n",
      "src/use.ts": [
        'import { charge } from "@acme/billing";',
        'import * as billing from "@acme/billing/server";',
        'import { readFileSync } from "node:fs";',
        'import { undeclared } from "undeclared-pkg";',
        'import { login } from "@acme/auth";',
        "export const a = charge(1, 2);",
        "export const b = charge(3);",
        'export const c = billing.refund("x");',
        'export const d = readFileSync("f") && undeclared() && login("me");',
        "",
      ].join("\n"),
    });
    expect(s.produces).toEqual([
      {
        name: "@acme/auth",
        language: "ts",
        version: "2.1.0",
        symbols: [
          expect.objectContaining({ name: "Client", kind: "class", entry: "." }),
          expect.objectContaining({ name: "login", kind: "function", entry: ".", arity: { min: 1, max: 1 } }),
        ],
      },
    ]);
    // The internal module isn't reachable from the entry, and a re-export from another package is dropped.
    expect(JSON.stringify(s.produces)).not.toMatch(/secret|pad/);
    expect(s.consumes).toEqual([
      {
        package: "@acme/billing",
        entry: ".",
        symbol: "charge",
        usage: "call",
        argCounts: { min: 1, max: 2 },
        count: 2,
        paths: ["src/use.ts"],
        range: "^3.0.0",
      },
      {
        package: "@acme/billing",
        entry: "./server",
        symbol: "refund",
        usage: "call",
        argCounts: { min: 1, max: 1 },
        count: 1,
        paths: ["src/use.ts"],
        range: "^3.0.0",
      },
    ]);
    expect(s.truncated).toBe(false);
  });

  it("publishes a Python package's public names, its re-exports included, and uses of declared distributions", async () => {
    const s = await surfaceOf({
      "pyproject.toml":
        '[project]\nname = "acme-auth"\nversion = "1.0.0"\ndependencies = ["acme-billing>=1"]\n',
      "acme_auth/__init__.py": "from .core import login\n_private = 1\n\ndef helper(x):\n    return x\n",
      "acme_auth/core.py":
        "def login(user, remember=False):\n    return True\n\ndef internal():\n    return 1\n",
      "app.py":
        "import os\nfrom acme_billing import charge\nimport acme_billing.http as h\n\ncharge(1, currency='eur')\nh.post('/x')\nos.getcwd()\n",
    });
    expect(s.produces).toEqual([
      {
        name: "acme_auth",
        language: "py",
        version: "1.0.0",
        symbols: [
          expect.objectContaining({ name: "helper", entry: "." }),
          expect.objectContaining({
            name: "login",
            entry: ".",
            arity: expect.objectContaining({ min: 1, max: 2 }),
          }),
        ],
      },
    ]);
    expect(JSON.stringify(s.produces)).not.toMatch(/_private|internal/);
    expect(s.consumes.map((u) => [u.package, u.entry, u.symbol, u.usage, u.count])).toEqual([
      ["acme_billing", ".", "charge", "call", 1],
      ["acme_billing", "./http", "post", "call", 1],
    ]);
    expect(s.consumes[0]!.keywords).toEqual(["currency"]);
    // charge(1, currency='eur'): two arguments, one of them by position.
    expect(s.consumes[0]).toMatchObject({ argCounts: { min: 2, max: 2 }, positional: { min: 1, max: 1 } });
    // TypeScript calls are all positional: no separate count.
    expect(s.consumes.some((u) => u.package.startsWith("@") && u.positional)).toBe(false);
  });

  it("is empty for a repository that builds nothing and imports nothing declared", async () => {
    expect(await surfaceOf({ "src/a.ts": "export const a = 1;\n" })).toEqual({
      produces: [],
      consumes: [],
      truncated: false,
    });
  });
});
