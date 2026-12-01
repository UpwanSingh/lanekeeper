import { DEFAULT_CONFIG } from "@lanekeeper/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type FixtureRepo, makeRepo } from "../../../e2e/fixtures/make-repo.ts";
import { baseUses, createChangeContext } from "../src/changes/index.ts";

let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) r.cleanup();
  repos = [];
});

async function setup(files: Record<string, string>) {
  const repo = makeRepo(files);
  repos.push(repo);
  return createChangeContext(repo.dir, repo.git("rev-parse", "HEAD"), DEFAULT_CONFIG);
}

const LOGIN = "ts:src/auth.ts#login";

describe("baseUses", () => {
  it("finds every use of a symbol on the base branch, in files that import its module", async () => {
    const ctx = await setup({
      "src/auth.ts":
        "export function login(user: string) {\n  return user.length > 0;\n}\nexport const other = 1;\n",
      "src/app.ts": 'import { login } from "./auth";\n\nexport function main() {\n  return login("x");\n}\n',
      "src/billing.ts":
        'import { login, other } from "./auth";\nexport const pay = () => login("y") && other;\n',
      "src/unrelated.ts": "export const login = () => false;\nexport const z = login();\n",
    });
    const uses = await baseUses(ctx, [LOGIN, "ts:src/auth.ts#other"]);
    expect(uses.get(LOGIN)).toEqual([
      { file: "src/app.ts", line: 4 },
      { file: "src/billing.ts", line: 2 },
    ]);
    expect(uses.get("ts:src/auth.ts#other")).toEqual([{ file: "src/billing.ts", line: 2 }]);
  });

  it("follows re-exports through barrel files", async () => {
    const ctx = await setup({
      "src/auth.ts": "export function login(user: string) {\n  return !!user;\n}\n",
      "src/index.ts": 'export { login } from "./auth";\n',
      "src/page.ts": 'import { login } from "./index";\nexport const p = login("a");\n',
    });
    expect((await baseUses(ctx, [LOGIN])).get(LOGIN)).toEqual([{ file: "src/page.ts", line: 2 }]);
  });

  it("works for Python modules", async () => {
    const ctx = await setup({
      "app/auth.py": "def login(user):\n    return bool(user)\n",
      "app/views.py": "from app.auth import login\n\n\ndef home():\n    return login('x')\n",
    });
    const id = "py:app/auth.py#login";
    expect((await baseUses(ctx, [id])).get(id)).toEqual([{ file: "app/views.py", line: 5 }]);
  });

  it("returns an empty list for a symbol nobody uses, and nothing for ids it can't read", async () => {
    const ctx = await setup({ "src/auth.ts": "export function login() {\n  return 1;\n}\n" });
    const uses = await baseUses(ctx, [LOGIN, "not-a-symbol-id"]);
    expect(uses.get(LOGIN)).toEqual([]);
    expect(uses.has("not-a-symbol-id")).toBe(false);
  });
});
