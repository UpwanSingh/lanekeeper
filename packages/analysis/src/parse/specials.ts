import type { SpecialItem } from "./types.js";

/**
 * Language-agnostic special extractors (PLAN §8): migrations, dependency manifests, lockfiles, env files.
 * Routes and env usages inside code come from the language adapters.
 */

const MIGRATION_DIRS = /(^|\/)(migrations?|migrate|versions)(\/|$)/i;
const MIGRATION_PATHS = /(^|\/)(prisma\/migrations|alembic\/versions|db\/migrate|migrations?|migrate)\//i;

export function isMigrationPath(path: string): boolean {
  return MIGRATION_PATHS.test(path) || MIGRATION_DIRS.test(path.slice(0, path.lastIndexOf("/") + 1));
}

/** Sequence key from a migration filename: leading number (`0042_x.sql` → `0042`), timestamp, or Prisma dir. */
export function migrationSequence(path: string): string | null {
  const parts = path.split("/");
  const base = parts.at(-1) ?? "";
  const dir = parts.at(-2) ?? "";
  const fromBase = /^(\d{3,})[_\-.]/.exec(base) ?? /^(\d{3,})$/.exec(base.replace(/\.\w+$/, ""));
  if (fromBase) return fromBase[1] ?? null;
  // prisma: migrations/20240101120000_name/migration.sql
  const fromDir = /^(\d{8,})[_-]/.exec(dir);
  if (fromDir && /^migration\.sql$/.test(base)) return fromDir[1] ?? null;
  // alembic: <rev>_<slug>.py — revision ids are hex; use the file's `revision = "..."` if present (caller passes content)
  return null;
}

const SQL_TABLE = /\b(?:create|alter|drop)\s+table\s+(?:if\s+(?:not\s+)?exists\s+)?["`[]?([\w.]+)["`\]]?/gi;

export function tablesTouched(content: string): string[] {
  const out = new Set<string>();
  for (const m of content.matchAll(SQL_TABLE)) {
    const t = m[1];
    if (t) out.add(t.toLowerCase());
  }
  // prisma / knex / typeorm style helpers
  for (const m of content.matchAll(/\b(?:createTable|alterTable|dropTable|table)\(\s*["'`](\w+)["'`]/g)) {
    const t = m[1];
    if (t) out.add(t.toLowerCase());
  }
  for (const m of content.matchAll(
    /\bop\.(?:create_table|drop_table|add_column|drop_column|alter_column)\(\s*["'](\w+)["']/g,
  )) {
    const t = m[1];
    if (t) out.add(t.toLowerCase());
  }
  return [...out].sort();
}

export function extractMigration(path: string, content: string): SpecialItem[] {
  if (!isMigrationPath(path)) return [];
  let seq = migrationSequence(path);
  if (!seq) {
    const rev = /^\s*revision\s*[:=]\s*["']([\w]+)["']/m.exec(content);
    if (rev) seq = rev[1] ?? null;
  }
  if (!seq) return [];
  const tables = tablesTouched(content);
  return [{ kind: "migration", key: seq, value: JSON.stringify(tables), line: 1, meta: { tables, path } }];
}

export const LOCKFILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "poetry.lock",
  "Pipfile.lock",
  "uv.lock",
  "Cargo.lock",
  "go.sum",
  "Gemfile.lock",
  "composer.lock",
  "pdm.lock",
]);

export function extractLockfile(path: string): SpecialItem[] {
  const base = path.slice(path.lastIndexOf("/") + 1);
  return LOCKFILES.has(base) ? [{ kind: "lockfile", key: path, line: 1 }] : [];
}

function depItem(eco: string, name: string, version: string, line: number, section?: string): SpecialItem {
  const item: SpecialItem = { kind: "dependency", key: `dep:${eco}:${name}`, value: version.trim(), line };
  if (section) item.meta = { section };
  return item;
}

function lineOf(content: string, needle: string, from = 0): number {
  const idx = content.indexOf(needle, from);
  if (idx === -1) return 1;
  return content.slice(0, idx).split("\n").length;
}

export function extractDependencies(path: string, content: string): SpecialItem[] {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const out: SpecialItem[] = [];
  if (base === "package.json") {
    let json: unknown;
    try {
      json = JSON.parse(content);
    } catch {
      return out;
    }
    if (typeof json !== "object" || json === null) return out;
    const obj = json as Record<string, unknown>;
    for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      const deps = obj[section];
      if (typeof deps !== "object" || deps === null) continue;
      for (const [name, ver] of Object.entries(deps as Record<string, unknown>)) {
        if (typeof ver === "string")
          out.push(depItem("npm", name, ver, lineOf(content, `"${name}"`), section));
      }
    }
    return out;
  }
  if (base === "pyproject.toml") {
    // [project] dependencies = ["pkg>=1", ...]  and  [tool.poetry.dependencies] pkg = "^1"
    const depsArr = /^\s*dependencies\s*=\s*\[([\s\S]*?)\]/m.exec(content);
    if (depsArr) {
      for (const m of (depsArr[1] ?? "").matchAll(/["']([A-Za-z0-9_.\-[\]]+)\s*([^"']*)["']/g)) {
        const name = (m[1] ?? "")
          .replace(/\[.*\]$/, "")
          .toLowerCase()
          .replace(/_/g, "-");
        out.push(depItem("pypi", name, m[2] ?? "", lineOf(content, m[0])));
      }
    }
    const poetry = /^\[tool\.poetry\.(?:dev-)?dependencies\]\s*\n([\s\S]*?)(?=^\[|(?![\s\S]))/gm;
    for (const sec of content.matchAll(poetry)) {
      for (const l of (sec[1] ?? "").split("\n")) {
        const m = /^\s*([A-Za-z0-9_.-]+)\s*=\s*(.+?)\s*$/.exec(l);
        if (m && m[1] !== "python")
          out.push(
            depItem("pypi", (m[1] ?? "").toLowerCase().replace(/_/g, "-"), m[2] ?? "", lineOf(content, l)),
          );
      }
    }
    return out;
  }
  if (/^requirements[\w.-]*\.txt$/.test(base)) {
    content.split("\n").forEach((l, i) => {
      const t = l.trim();
      if (!t || t.startsWith("#") || t.startsWith("-")) return;
      const m = /^([A-Za-z0-9_.-]+)(\[[^\]]*\])?\s*(.*)$/.exec(t);
      if (m)
        out.push(
          depItem(
            "pypi",
            (m[1] ?? "").toLowerCase().replace(/_/g, "-"),
            (m[3] ?? "").split(/\s+#/)[0] ?? "",
            i + 1,
          ),
        );
    });
    return out;
  }
  if (base === "go.mod") {
    content.split("\n").forEach((l, i) => {
      const m = /^\s*(?:require\s+)?([\w.\-/]+\.[\w\-/]+)\s+(v[\w.\-+]+)/.exec(l);
      if (m && !l.trim().startsWith("//") && !l.trim().startsWith("module"))
        out.push(depItem("go", m[1] ?? "", m[2] ?? "", i + 1));
    });
    return out;
  }
  if (base === "Cargo.toml") {
    const sections = /^\[((?:[\w-]+\.)?(?:dev-|build-)?dependencies)\]\s*\n([\s\S]*?)(?=^\[|(?![\s\S]))/gm;
    for (const sec of content.matchAll(sections)) {
      for (const l of (sec[2] ?? "").split("\n")) {
        const m = /^\s*([A-Za-z0-9_-]+)\s*=\s*(.+?)\s*$/.exec(l);
        if (!m) continue;
        const raw = m[2] ?? "";
        const ver = /version\s*=\s*"([^"]+)"/.exec(raw)?.[1] ?? raw.replace(/^"|"$/g, "");
        out.push(depItem("cargo", m[1] ?? "", ver, lineOf(content, l), sec[1]));
      }
    }
    return out;
  }
  return out;
}

export function isEnvFile(path: string): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1);
  return /^\.env(\..+)?$/.test(base) && !base.endsWith(".local");
}

export function extractEnvFile(path: string, content: string): SpecialItem[] {
  if (!isEnvFile(path)) return [];
  const out: SpecialItem[] = [];
  content.split("\n").forEach((l, i) => {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(l);
    if (m) out.push({ kind: "env", key: `env:${m[1]}`, value: (m[2] ?? "").trim(), line: i + 1 });
  });
  return out;
}

/** All file-pattern specials for a path. */
export function extractFileSpecials(path: string, content: string): SpecialItem[] {
  return [
    ...extractMigration(path, content),
    ...extractLockfile(path),
    ...extractDependencies(path, content),
    ...extractEnvFile(path, content),
  ];
}
