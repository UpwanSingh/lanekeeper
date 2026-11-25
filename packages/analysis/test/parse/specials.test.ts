import { describe, expect, it } from "vitest";
import { extractFileSpecials, migrationSequence, tablesTouched } from "../../src/parse/specials.js";

describe("special extractors", () => {
  it("migrations: numeric, timestamp, prisma, alembic", () => {
    expect(migrationSequence("db/migrations/0042_add_users.sql")).toBe("0042");
    expect(migrationSequence("migrations/20240101120000_init.js")).toBe("20240101120000");
    expect(migrationSequence("prisma/migrations/20240101120000_init/migration.sql")).toBe("20240101120000");
    expect(migrationSequence("src/app.ts")).toBeNull();
    const alembic = extractFileSpecials(
      "alembic/versions/ae1027a6acf_add_col.py",
      'revision = "ae1027a6acf"\ndef upgrade():\n    op.add_column("users", sa.Column("x"))\n',
    );
    expect(alembic).toEqual([
      {
        kind: "migration",
        key: "ae1027a6acf",
        value: '["users"]',
        line: 1,
        meta: { tables: ["users"], path: "alembic/versions/ae1027a6acf_add_col.py" },
      },
    ]);
    expect(
      tablesTouched(
        'CREATE TABLE IF NOT EXISTS `orders` (id int);\nALTER TABLE users ADD x int;\nalter table "Users" drop y;',
      ),
    ).toEqual(["orders", "users"]);
    const sql = extractFileSpecials("db/migrations/0042_x.sql", "create table a(); alter table b add c int;");
    expect(sql[0]).toMatchObject({ kind: "migration", key: "0042", meta: { tables: ["a", "b"] } });
  });

  it("dependencies: package.json, pyproject, requirements, go.mod, Cargo.toml", () => {
    const pkg = extractFileSpecials(
      "package.json",
      JSON.stringify({ dependencies: { react: "^18.3.0" }, devDependencies: { vitest: "^3" } }, null, 2),
    );
    expect(pkg.map((d) => [d.key, d.value])).toEqual([
      ["dep:npm:react", "^18.3.0"],
      ["dep:npm:vitest", "^3"],
    ]);
    const py = extractFileSpecials(
      "pyproject.toml",
      '[project]\nname = "x"\ndependencies = [\n  "requests>=2.0",\n  "Pydantic_Core==2.1",\n]\n[tool.poetry.dependencies]\npython = "^3.11"\nhttpx = "^0.27"\n',
    );
    expect(py.map((d) => [d.key, d.value])).toEqual([
      ["dep:pypi:requests", ">=2.0"],
      ["dep:pypi:pydantic-core", "==2.1"],
      ["dep:pypi:httpx", '"^0.27"'],
    ]);
    const req = extractFileSpecials(
      "requirements-dev.txt",
      "# c\nFlask==3.0.0\nnumpy>=1,<2  # pin\n-r base.txt\n",
    );
    expect(req.map((d) => [d.key, d.value])).toEqual([
      ["dep:pypi:flask", "==3.0.0"],
      ["dep:pypi:numpy", ">=1,<2"],
    ]);
    const go = extractFileSpecials(
      "go.mod",
      "module example.com/m\n\ngo 1.22\n\nrequire (\n\tgithub.com/x/y v1.2.3\n\tgolang.org/x/net v0.1.0 // indirect\n)\n",
    );
    expect(go.map((d) => [d.key, d.value])).toEqual([
      ["dep:go:github.com/x/y", "v1.2.3"],
      ["dep:go:golang.org/x/net", "v0.1.0"],
    ]);
    const cargo = extractFileSpecials(
      "Cargo.toml",
      '[package]\nname = "a"\n\n[dependencies]\nserde = { version = "1.0", features = ["derive"] }\ntokio = "1"\n\n[dev-dependencies]\nrstest = "0.18"\n',
    );
    expect(cargo.map((d) => [d.key, d.value])).toEqual([
      ["dep:cargo:serde", "1.0"],
      ["dep:cargo:tokio", "1"],
      ["dep:cargo:rstest", "0.18"],
    ]);
  });

  it("lockfiles and env files", () => {
    expect(extractFileSpecials("pnpm-lock.yaml", "x")).toEqual([
      { kind: "lockfile", key: "pnpm-lock.yaml", line: 1 },
    ]);
    expect(extractFileSpecials("sub/Cargo.lock", "x")[0]?.kind).toBe("lockfile");
    const env = extractFileSpecials(
      ".env.example",
      "# comment\nDATABASE_URL=postgres://x\nexport PORT = 3000\nBAD LINE\n",
    );
    expect(env).toEqual([
      { kind: "env", key: "env:DATABASE_URL", value: "postgres://x", line: 2 },
      { kind: "env", key: "env:PORT", value: "3000", line: 3 },
    ]);
    expect(extractFileSpecials(".env.local", "SECRET=1")).toEqual([]);
  });
});
