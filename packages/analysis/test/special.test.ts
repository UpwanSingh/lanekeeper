import { hex16 } from "@lanekeeper/protocol";
import { describe, expect, it } from "vitest";
import { extractSpecial, isSpecialPath, nextRoute } from "../src/parse/special.ts";
import type { SpecialFact } from "../src/parse/types.ts";

function facts(path: string, content = ""): SpecialFact[] {
  return extractSpecial(path, content).facts;
}

function deps(path: string, content: string): [string, string][] {
  return facts(path, content).flatMap((f) =>
    f.kind === "dependency" ? [[f.name, f.version] as [string, string]] : [],
  );
}

describe("migrations", () => {
  it("parses numbered SQL migrations with tables", () => {
    const sql = `
      CREATE TABLE IF NOT EXISTS "public"."Users" (id int);
      alter table orders add column note text;
      DROP TABLE IF EXISTS \`legacy_items\`;
      CREATE UNIQUE INDEX users_email_idx ON public.users (email);
      create index concurrently if not exists o_idx on only "Orders" (id);
    `;
    expect(facts("db/migrations/0042_add_users.sql", sql)).toEqual([
      {
        kind: "migration",
        file: "db/migrations/0042_add_users.sql",
        dir: "db/migrations",
        seq: "0042",
        seqType: "number",
        tables: ["legacy_items", "orders", "users"],
      },
    ]);
  });

  it("classifies 12+ digit prefixes as timestamps (Rails)", () => {
    const rb = `
class CreateUsers < ActiveRecord::Migration[7.1]
  def change
    create_table :users do |t|
      t.string :email
    end
    add_column :accounts, :plan, :string
    remove_column "profiles", :bio
    change_table(:teams) { |t| t.remove :x }
    drop_table :sessions
  end
end`;
    const [f] = facts("db/migrate/20240115093000_create_users.rb", rb);
    expect(f).toMatchObject({
      kind: "migration",
      dir: "db/migrate",
      seq: "20240115093000",
      seqType: "timestamp",
      tables: ["accounts", "profiles", "sessions", "teams", "users"],
    });
  });

  it("uses the Prisma migrations folder as dir and the subfolder name as seq", () => {
    const [f] = facts("prisma/migrations/20240301120000_init/migration.sql", 'CREATE TABLE "Post" (id int);');
    expect(f).toEqual({
      kind: "migration",
      file: "prisma/migrations/20240301120000_init/migration.sql",
      dir: "prisma/migrations",
      seq: "20240301120000",
      seqType: "timestamp",
      tables: ["post"],
    });
  });

  it("keys Alembic revisions by their parent revision", () => {
    const py = `"""add users"""
revision = "b2c3"
down_revision = 'a1b2'

def upgrade():
    op.create_table('users', sa.Column('id', sa.Integer))
    op.add_column("orders", sa.Column('x', sa.Integer))
    op.alter_column('items', 'name')
    op.drop_table('old')
`;
    expect(facts("alembic/versions/b2c3_add_users.py", py)).toEqual([
      {
        kind: "migration",
        file: "alembic/versions/b2c3_add_users.py",
        dir: "alembic/versions",
        seq: "parent:a1b2",
        seqType: "number",
        tables: ["items", "old", "orders", "users"],
      },
    ]);
  });

  it("handles typed down_revision, None, and merge tuples", () => {
    const typed = 'down_revision: Union[str, None] = "abc123"\n';
    expect(facts("backend/alembic/versions/x.py", typed)[0]).toMatchObject({ seq: "parent:abc123" });
    expect(facts("alembic/versions/first.py", "down_revision = None\n")[0]).toMatchObject({
      seq: "parent:root",
    });
    const merge = "down_revision = ('ff01', 'ee02')\n";
    expect(facts("alembic/versions/m.py", merge)[0]).toMatchObject({ seq: "parent:ee02,ff01" });
  });

  it("detects Alembic-style files in any migrations folder by down_revision", () => {
    const [f] = facts("app/migrations/versions/9f8e_add.py", "down_revision = '1234'\n");
    expect(f).toMatchObject({ dir: "app/migrations/versions", seq: "parent:1234", seqType: "number" });
  });

  it("parses Django and Knex migrations", () => {
    expect(facts("shop/migrations/0007_auto.py", "")[0]).toMatchObject({
      dir: "shop/migrations",
      seq: "0007",
      seqType: "number",
      tables: [],
    });
    const knex = `
exports.up = (knex) => knex.schema
  .createTable('users', (t) => t.increments())
  .alterTable("orders", (t) => t.string("x"))
  .table('items', (t) => t.dropColumn('y'));
`;
    expect(facts("migrations/20231010101010_init.js", knex)[0]).toMatchObject({
      dir: "migrations",
      seq: "20231010101010",
      seqType: "timestamp",
      tables: ["items", "orders", "users"],
    });
  });

  it("keeps sub-folders of a migrations dir apart", () => {
    expect(facts("migrations/postgres/0001_init.up.sql", "")[0]).toMatchObject({
      dir: "migrations/postgres",
      seq: "0001",
    });
  });

  it("produces no fact without a parsable sequence", () => {
    expect(facts("migrations/README.sql", "CREATE TABLE x (id int);")).toEqual([]);
    expect(facts("app/migrations/__init__.py", "")).toEqual([]);
    expect(facts("prisma/migrations/migration_lock.toml", 'provider = "postgresql"')).toEqual([]);
  });

  it("ignores files outside migration folders and with other extensions", () => {
    expect(isSpecialPath("src/db/0001_init.sql")).toBe(false);
    expect(isSpecialPath("migrations/0001_notes.md")).toBe(false);
    expect(isSpecialPath("src/migrationsHelper/0001.ts")).toBe(false);
    expect(isSpecialPath("db/migrations/0001_init.sql")).toBe(true);
    expect(isSpecialPath("db/migrate/20240101000000_x.rb")).toBe(true);
    expect(isSpecialPath("prisma/migrations/20240101000000_x/migration.sql")).toBe(true);
    expect(isSpecialPath("alembic/versions/abc.py")).toBe(true);
  });

  it("handles names with spaces and unusual characters", () => {
    const [f] = facts("db/migrations/0003 add: users?.sql", "ALTER TABLE [dbo].[Users] ADD x int;");
    expect(f).toMatchObject({ seq: "0003", seqType: "number", tables: ["users"] });
  });
});

describe("dependency manifests", () => {
  it("reads every package.json dependency section", () => {
    const pkg = JSON.stringify({
      name: "app",
      dependencies: { react: "^18.3.1" },
      devDependencies: { vitest: "4.0.0" },
      peerDependencies: { "react-dom": ">=18" },
      optionalDependencies: { fsevents: "2.3.3" },
    });
    expect(facts("apps/web/package.json", pkg)).toEqual([
      {
        kind: "dependency",
        file: "apps/web/package.json",
        ecosystem: "npm",
        name: "react",
        version: "^18.3.1",
      },
      {
        kind: "dependency",
        file: "apps/web/package.json",
        ecosystem: "npm",
        name: "vitest",
        version: "4.0.0",
      },
      {
        kind: "dependency",
        file: "apps/web/package.json",
        ecosystem: "npm",
        name: "react-dom",
        version: ">=18",
      },
      {
        kind: "dependency",
        file: "apps/web/package.json",
        ecosystem: "npm",
        name: "fsevents",
        version: "2.3.3",
      },
    ]);
  });

  it("returns no facts for malformed or odd package.json", () => {
    expect(facts("package.json", "{ not json")).toEqual([]);
    expect(facts("package.json", "[1,2]")).toEqual([]);
    expect(facts("package.json", '{"dependencies": ["react"]}')).toEqual([]);
    expect(deps("package.json", '{"dependencies": {"a": "1", "b": 2}}')).toEqual([["a", "1"]]);
  });

  it("reads pyproject [project] and poetry dependencies with PEP 503 names", () => {
    const toml = `
[project]
name = "svc"
dependencies = [
  "Requests>=2.31",
  "Django[argon2] ~= 5.0 ; python_version > '3.10'",
  "zope.interface",
  "my_pkg @ https://example.com/my_pkg.whl",
]

[tool.poetry.dependencies]
python = "^3.11"
Flask__Login = "^0.6"
sqlalchemy = { version = "^2.0", extras = ["asyncio"] }
local-lib = { path = "../lib" }

[tool.poetry.group.dev.dependencies]
pytest = "^8"
`;
    expect(deps("pyproject.toml", toml)).toEqual([
      ["requests", ">=2.31"],
      ["django", "~= 5.0"],
      ["zope-interface", ""],
      ["my-pkg", "@ https://example.com/my_pkg.whl"],
      ["flask-login", "^0.6"],
      ["sqlalchemy", "^2.0"],
      ["local-lib", ""],
      ["pytest", "^8"],
    ]);
    expect(facts("pyproject.toml", toml)[0]).toMatchObject({ ecosystem: "pypi", file: "pyproject.toml" });
  });

  it("returns no facts for malformed TOML", () => {
    expect(facts("pyproject.toml", "[project\ndependencies = [")).toEqual([]);
    expect(facts("Cargo.toml", "[dependencies]\nserde = ")).toEqual([]);
  });

  it("reads requirements files", () => {
    const txt = `
# pinned
requests==2.31.0
-r base.txt
-e git+https://github.com/x/y.git#egg=y
--index-url https://pypi.example.com
Flask>=2  # web
numpy
Django[bcrypt] >=4,<5 ; python_version >= "3.10"
uvicorn==0.30.0 --hash=sha256:abcdef
https://example.com/pkg.tar.gz
`;
    expect(deps("services/api/requirements-dev.txt", txt)).toEqual([
      ["requests", "==2.31.0"],
      ["flask", ">=2"],
      ["numpy", ""],
      ["django", ">=4,<5"],
      ["uvicorn", "==0.30.0"],
    ]);
    expect(isSpecialPath("requirements.txt")).toBe(true);
    expect(isSpecialPath("notes.txt")).toBe(false);
  });

  it("reads go.mod require lines and blocks", () => {
    const mod = `module example.com/app

go 1.23

require github.com/pkg/errors v0.9.1

require (
	golang.org/x/sync v0.7.0
	github.com/stretchr/testify v1.9.0 // indirect
)

replace example.com/old => ../old
`;
    expect(facts("go.mod", mod)).toEqual([
      {
        kind: "dependency",
        file: "go.mod",
        ecosystem: "go",
        name: "github.com/pkg/errors",
        version: "v0.9.1",
      },
      { kind: "dependency", file: "go.mod", ecosystem: "go", name: "golang.org/x/sync", version: "v0.7.0" },
      {
        kind: "dependency",
        file: "go.mod",
        ecosystem: "go",
        name: "github.com/stretchr/testify",
        version: "v1.9.0",
      },
    ]);
  });

  it("reads Cargo.toml dependency tables", () => {
    const toml = `
[package]
name = "app"
version = "0.1.0"

[dependencies]
serde = "1.0"
tokio = { version = "1.38", features = ["full"] }
local = { path = "../local" }

[dev-dependencies]
proptest = "1"

[build-dependencies]
cc = "1.1"

[workspace.dependencies]
anyhow = "1.0.86"
`;
    expect(deps("crates/app/Cargo.toml", toml)).toEqual([
      ["serde", "1.0"],
      ["tokio", "1.38"],
      ["local", ""],
      ["proptest", "1"],
      ["cc", "1.1"],
      ["anyhow", "1.0.86"],
    ]);
    expect(facts("Cargo.toml", toml)[0]).toMatchObject({ ecosystem: "cargo" });
  });
});

describe("lockfiles", () => {
  it.each([
    "package-lock.json",
    "pnpm-lock.yaml",
    "apps/web/yarn.lock",
    "bun.lockb",
    "bun.lock",
    "poetry.lock",
    "uv.lock",
    "Pipfile.lock",
    "Cargo.lock",
    "go.sum",
    "Gemfile.lock",
    "composer.lock",
  ])("records %s without parsing it", (path) => {
    expect(isSpecialPath(path)).toBe(true);
    expect(facts(path, "garbage {{{")).toEqual([{ kind: "lockfile", file: path }]);
  });

  it("does not treat look-alikes as lockfiles", () => {
    expect(isSpecialPath("docs/yarn.lock.md")).toBe(false);
    expect(isSpecialPath("my-package-lock.json")).toBe(false);
  });
});

describe("env declarations", () => {
  it("hashes values and never exposes them", () => {
    const env = `# database
DATABASE_URL="postgres://localhost/db"
export API_KEY='secret-123'

EMPTY=
PLAIN=hello world # trailing comment
not a line
`;
    const out = facts("config/.env.example", env);
    expect(out).toEqual([
      {
        kind: "env",
        file: "config/.env.example",
        name: "DATABASE_URL",
        valueHash: hex16("postgres://localhost/db"),
      },
      { kind: "env", file: "config/.env.example", name: "API_KEY", valueHash: hex16("secret-123") },
      { kind: "env", file: "config/.env.example", name: "EMPTY", valueHash: hex16("") },
      { kind: "env", file: "config/.env.example", name: "PLAIN", valueHash: hex16("hello world") },
    ]);
    expect(JSON.stringify(out)).not.toContain("secret-123");
    expect(JSON.stringify(out)).not.toContain("postgres://");
  });

  it("covers every template name and skips real env files", () => {
    for (const name of [".env.example", ".env.sample", ".env.template", ".env.defaults"]) {
      expect(isSpecialPath(`apps/api/${name}`)).toBe(true);
    }
    expect(isSpecialPath(".env")).toBe(false);
    expect(isSpecialPath(".env.local")).toBe(false);
  });
});

describe("file-based routes", () => {
  it("maps app router route handlers", () => {
    expect(nextRoute("app/users/[id]/route.ts")).toEqual({ path: "/users/:id", methodFromExports: true });
    expect(nextRoute("src/app/(admin)/@modal/docs/[...slug]/route.js")).toEqual({
      path: "/docs/*slug",
      methodFromExports: true,
    });
    expect(nextRoute("app/shop/[[...rest]]/route.tsx")?.path).toBe("/shop/*rest");
    expect(nextRoute("app/route.ts")?.path).toBe("/");
    expect(nextRoute("app/(marketing)/route.ts")?.path).toBe("/");
    expect(nextRoute("apps/web/src/app/api/health/route.ts")?.path).toBe("/api/health");
  });

  it("maps pages/api handlers", () => {
    expect(nextRoute("pages/api/users/[id].ts")).toEqual({
      path: "/api/users/:id",
      methodFromExports: false,
    });
    expect(nextRoute("src/pages/api/users/index.js")?.path).toBe("/api/users");
    expect(nextRoute("pages/api/index.ts")?.path).toBe("/api");
    expect(nextRoute("pages/api/[...all].ts")?.path).toBe("/api/*all");
  });

  it("returns null for non-route files", () => {
    expect(nextRoute("app/users/page.tsx")).toBeNull();
    expect(nextRoute("app/_lib/route.ts")).toBeNull();
    expect(nextRoute("app/users/route.py")).toBeNull();
    expect(nextRoute("pages/users/[id].tsx")).toBeNull();
    expect(nextRoute("pages/api/types.d.ts")).toBeNull();
    expect(nextRoute("src/routes/users.ts")).toBeNull();
  });

  it("emits an ANY route for pages/api files and none for app route handlers", () => {
    expect(extractSpecial("pages/api/users/[id].ts", "export default function h() {}")).toEqual({
      facts: [],
      routes: [{ method: "ANY", path: "/api/users/:id", line: 1 }],
    });
    expect(extractSpecial("app/users/route.ts", "export async function GET() {}")).toEqual({
      facts: [],
      routes: [],
    });
    expect(isSpecialPath("pages/api/users/[id].ts")).toBe(true);
    expect(isSpecialPath("app/users/route.ts")).toBe(true);
  });
});

describe("isSpecialPath", () => {
  it("is false for ordinary source and docs", () => {
    expect(isSpecialPath("src/index.ts")).toBe(false);
    expect(isSpecialPath("README.md")).toBe(false);
    expect(isSpecialPath("package.json.bak")).toBe(false);
  });

  it("returns empty results for non-special paths", () => {
    expect(extractSpecial("src/index.ts", "export const x = 1;")).toEqual({ facts: [], routes: [] });
  });
});
