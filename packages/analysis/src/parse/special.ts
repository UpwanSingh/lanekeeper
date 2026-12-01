import { hex16 } from "@lanekeeper/protocol";
import { parse as parseToml } from "smol-toml";
import type { RouteDecl, SpecialFact } from "./types.ts";

type DependencyFact = Extract<SpecialFact, { kind: "dependency" }>;
type Ecosystem = DependencyFact["ecosystem"];

const LOCKFILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
  "poetry.lock",
  "uv.lock",
  "Pipfile.lock",
  "Cargo.lock",
  "go.sum",
  "Gemfile.lock",
  "composer.lock",
]);

const ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template", ".env.defaults"]);

const MIGRATION_EXT = /\.(sql|py|rb|ts|js)$/;
const REQUIREMENTS = /^requirements[^/]*\.txt$/;

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function dirname(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when the file lives under a migrations folder and has a migration-capable extension. */
export function isMigrationPath(path: string): boolean {
  if (!MIGRATION_EXT.test(path)) return false;
  const dirs = path.split("/").slice(0, -1);
  return dirs.some(
    (d, i) => d === "migrations" || d === "migrate" || (d === "versions" && dirs[i - 1] === "alembic"),
  );
}

function isManifest(name: string): boolean {
  return (
    name === "package.json" ||
    name === "pyproject.toml" ||
    name === "go.mod" ||
    name === "Cargo.toml" ||
    REQUIREMENTS.test(name)
  );
}

/** True for every path this module extracts facts or routes from. */
export function isSpecialPath(path: string): boolean {
  const name = basename(path);
  return (
    LOCKFILES.has(name) ||
    ENV_TEMPLATES.has(name) ||
    isManifest(name) ||
    isMigrationPath(path) ||
    nextRoute(path) !== null
  );
}

/** Facts and routes declared by a special file. Pure string processing; never throws on bad content. */
export function extractSpecial(path: string, content: string): { facts: SpecialFact[]; routes: RouteDecl[] } {
  const facts: SpecialFact[] = [];
  const routes: RouteDecl[] = [];
  const name = basename(path);
  if (LOCKFILES.has(name)) facts.push({ kind: "lockfile", file: path });
  else if (ENV_TEMPLATES.has(name)) facts.push(...envFacts(path, content));
  else if (isManifest(name)) facts.push(...manifestFacts(path, name, content));
  if (isMigrationPath(path)) {
    const migration = migrationFact(path, content);
    if (migration) facts.push(migration);
  }
  const route = nextRoute(path);
  if (route && !route.methodFromExports) routes.push({ method: "ANY", path: route.path, line: 1 });
  return { facts, routes };
}

// ---------------------------------------------------------------------------------------------------------
// Migrations

const IDENT = String.raw`((?:[\`"\[]?[\w$]+[\`"\]]?\s*\.\s*)*[\`"\[]?[\w$]+[\`"\]]?)`;

const TABLE_PATTERNS: RegExp[] = [
  new RegExp(
    String.raw`\bCREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?(?:(?:TEMP|TEMPORARY|UNLOGGED)\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${IDENT}`,
    "gi",
  ),
  new RegExp(String.raw`\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${IDENT}`, "gi"),
  new RegExp(String.raw`\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?${IDENT}`, "gi"),
  new RegExp(String.raw`\bCREATE\s+(?:UNIQUE\s+)?INDEX\b[^;]{0,300}?\bON\s+(?:ONLY\s+)?${IDENT}`, "gi"),
  // Rails (`create_table :users`) and Alembic (`op.create_table('users'`): first argument is the table.
  /\b(?:create_table|change_table|drop_table|add_column|remove_column|rename_column|change_column|add_index|remove_index|add_reference|remove_reference|alter_column|drop_column|batch_alter_table)\s*\(?\s*(?::|["'])([\w.]+)/g,
  // Knex / Kysely schema builders.
  /\b(?:createTable|createTableIfNotExists|alterTable|dropTable|dropTableIfExists)\s*\(\s*["'`]([\w.]+)/g,
  /\.table\s*\(\s*["'`]([\w.]+)/g,
];

function cleanTable(raw: string): string {
  const last = raw.split(".").at(-1) ?? raw;
  return last.replace(/[`"[\]\s]/g, "").toLowerCase();
}

function migrationTables(content: string): string[] {
  const tables = new Set<string>();
  for (const pattern of TABLE_PATTERNS) {
    for (const m of content.matchAll(pattern)) {
      const table = cleanTable(m[1] ?? "");
      if (table) tables.add(table);
    }
  }
  return [...tables].sort();
}

/** Alembic parent revision(s): "root" for `None`, sorted and comma-joined for merge revisions. */
function alembicParent(content: string): string | null {
  const m = /^down_revision\s*(?::[^=\n]*)?=\s*(.+?)\s*$/m.exec(content);
  if (!m) return null;
  const value = m[1] ?? "";
  if (/^None\b/.test(value)) return "root";
  const revs = [...value.matchAll(/["']([^"']+)["']/g)].map((r) => r[1] ?? "").filter(Boolean);
  return revs.length > 0 ? revs.sort().join(",") : null;
}

function seqFact(path: string, dir: string, seq: string, content: string): SpecialFact {
  return {
    kind: "migration",
    file: path,
    dir,
    seq,
    seqType: seq.length >= 12 ? "timestamp" : "number",
    tables: migrationTables(content),
  };
}

function migrationFact(path: string, content: string): SpecialFact | null {
  const dir = dirname(path);
  if (path.endsWith(".py")) {
    const parent = alembicParent(content);
    if (parent) {
      return {
        kind: "migration",
        file: path,
        dir,
        seq: `parent:${parent}`,
        seqType: "number",
        tables: migrationTables(content),
      };
    }
  }
  const own = /^\d+/.exec(basename(path));
  if (own) return seqFact(path, dir, own[0], content);
  // Prisma-style: `<migrations>/<seq>_name/migration.sql`, sequenced by the folder.
  const folder = /^\d+/.exec(basename(dir));
  if (folder) return seqFact(path, dirname(dir), folder[0], content);
  return null;
}

// ---------------------------------------------------------------------------------------------------------
// Dependency manifests

function depFact(file: string, ecosystem: Ecosystem, name: string, version: string): DependencyFact {
  return { kind: "dependency", file, ecosystem, name, version };
}

/** Collects facts keeping the first declaration of each name. */
class DepList {
  readonly facts: DependencyFact[] = [];
  private readonly seen = new Set<string>();
  private readonly file: string;
  private readonly ecosystem: Ecosystem;
  constructor(file: string, ecosystem: Ecosystem) {
    this.file = file;
    this.ecosystem = ecosystem;
  }
  add(name: string, version: string): void {
    if (this.seen.has(name)) return;
    this.seen.add(name);
    this.facts.push(depFact(this.file, this.ecosystem, name, version));
  }
}

function manifestFacts(path: string, name: string, content: string): DependencyFact[] {
  if (name === "package.json") return packageJsonDeps(path, content);
  if (name === "pyproject.toml") return pyprojectDeps(path, content);
  if (name === "go.mod") return goModDeps(path, content);
  if (name === "Cargo.toml") return cargoDeps(path, content);
  return requirementsDeps(path, content);
}

function parseJson(content: string): unknown {
  try {
    return JSON.parse(content);
  } catch {
    // Malformed manifest (e.g. mid-edit): by contract it yields no facts.
    return null;
  }
}

function parseTomlTable(content: string): Record<string, unknown> | null {
  try {
    return parseToml(content);
  } catch {
    // Malformed manifest (e.g. mid-edit): by contract it yields no facts.
    return null;
  }
}

const NPM_SECTIONS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

function packageJsonDeps(path: string, content: string): DependencyFact[] {
  const pkg = parseJson(content);
  if (!isRecord(pkg)) return [];
  const list = new DepList(path, "npm");
  for (const section of NPM_SECTIONS) {
    const deps = pkg[section];
    if (!isRecord(deps)) continue;
    for (const [name, version] of Object.entries(deps)) {
      if (typeof version === "string") list.add(name, version);
    }
  }
  return list.facts;
}

/** PEP 503 normalized project name. */
function normalizePypi(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, "-");
}

/** Name and version specifier of a PEP 508 requirement string, or null when it is not one. */
function parsePep508(spec: string): { name: string; version: string } | null {
  const m = /^\s*([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\s*(?:\[[^\]]*\])?\s*(.*)$/.exec(spec);
  if (!m) return null;
  const rest = (m[2] ?? "").split(";")[0]?.trim() ?? "";
  if (rest !== "" && !/^[=<>!~@(]/.test(rest)) return null;
  return { name: normalizePypi(m[1] ?? ""), version: rest };
}

/** Version from a TOML dependency value: a string, or a table's `version` key; "" otherwise. */
function tomlVersion(value: unknown): string {
  if (typeof value === "string") return value;
  if (isRecord(value) && typeof value.version === "string") return value.version;
  return "";
}

function pyprojectDeps(path: string, content: string): DependencyFact[] {
  const doc = parseTomlTable(content);
  if (!doc) return [];
  const list = new DepList(path, "pypi");
  const project = doc.project;
  if (isRecord(project) && Array.isArray(project.dependencies)) {
    for (const spec of project.dependencies) {
      const req = typeof spec === "string" ? parsePep508(spec) : null;
      if (req) list.add(req.name, req.version);
    }
  }
  const poetry = isRecord(doc.tool) ? doc.tool.poetry : undefined;
  if (isRecord(poetry)) {
    const tables: unknown[] = [poetry.dependencies, poetry["dev-dependencies"]];
    if (isRecord(poetry.group)) {
      for (const group of Object.values(poetry.group)) if (isRecord(group)) tables.push(group.dependencies);
    }
    for (const table of tables) {
      if (!isRecord(table)) continue;
      for (const [name, value] of Object.entries(table)) {
        if (name.toLowerCase() !== "python") list.add(normalizePypi(name), tomlVersion(value));
      }
    }
  }
  return list.facts;
}

function requirementsDeps(path: string, content: string): DependencyFact[] {
  const list = new DepList(path, "pypi");
  for (const raw of content.split(/\r?\n/)) {
    const line =
      raw
        .replace(/(^|\s)#.*$/, "")
        .split(/\s+--/)[0]
        ?.trim() ?? "";
    if (line === "" || line.startsWith("-")) continue;
    const req = parsePep508(line);
    if (req) list.add(req.name, req.version);
  }
  return list.facts;
}

function goModDeps(path: string, content: string): DependencyFact[] {
  const list = new DepList(path, "go");
  let inBlock = false;
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.replace(/\/\/.*$/, "").trim();
    if (inBlock) {
      if (line === ")") inBlock = false;
      else addGoRequire(list, line);
    } else if (/^require\s*\($/.test(line)) {
      inBlock = true;
    } else if (line.startsWith("require ")) {
      addGoRequire(list, line.slice("require ".length).trim());
    }
  }
  return list.facts;
}

function addGoRequire(list: DepList, entry: string): void {
  const m = /^(\S+)\s+(v\S+)$/.exec(entry);
  if (m?.[1] && m[2]) list.add(m[1], m[2]);
}

function cargoDeps(path: string, content: string): DependencyFact[] {
  const doc = parseTomlTable(content);
  if (!doc) return [];
  const list = new DepList(path, "cargo");
  const workspace = isRecord(doc.workspace) ? doc.workspace.dependencies : undefined;
  const tables = [doc.dependencies, doc["dev-dependencies"], doc["build-dependencies"], workspace];
  for (const table of tables) {
    if (!isRecord(table)) continue;
    for (const [name, value] of Object.entries(table)) list.add(name, tomlVersion(value));
  }
  return list.facts;
}

// ---------------------------------------------------------------------------------------------------------
// Env templates

/** Value of a dotenv assignment: quoted values unwrapped, unquoted ones cut at an inline comment. */
function envValue(raw: string): string {
  const value = raw.trim();
  const quote = value[0];
  if (quote === '"' || quote === "'") {
    const end = value.indexOf(quote, 1);
    if (end !== -1) return value.slice(1, end);
  }
  return value.replace(/\s+#.*$/, "").trim();
}

function envFacts(path: string, content: string): SpecialFact[] {
  const out: SpecialFact[] = [];
  const seen = new Set<string>();
  for (const line of content.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=(.*)$/.exec(line);
    const name = m?.[1];
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push({ kind: "env", file: path, name, valueHash: hex16(envValue(m[2] ?? "")) });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// File-based routes (Next.js)

const APP_ROUTE_FILE = /^route\.(ts|js|tsx|jsx)$/;
const PAGES_API_FILE = /\.(ts|js|tsx|jsx)$/;

/** `[id]` → `:id`, `[...slug]` and `[[...slug]]` → `*slug`, anything else unchanged. */
function routeSegment(seg: string): string {
  const catchAll = /^\[\[?\.\.\.([^\]]+)\]\]?$/.exec(seg);
  if (catchAll) return `*${catchAll[1]}`;
  const dynamic = /^\[([^\]]+)\]$/.exec(seg);
  return dynamic ? `:${dynamic[1]}` : seg;
}

function joinRoute(segs: string[]): string {
  return `/${segs.map(routeSegment).join("/")}`;
}

/**
 * URL path of a Next.js route file. App router `route.*` handlers take their methods from exported
 * functions; `pages/api` handlers serve every method.
 */
export function nextRoute(path: string): { path: string; methodFromExports: boolean } | null {
  const parts = path.split("/");
  const file = parts.at(-1) ?? "";
  const appIdx = parts.indexOf("app");
  if (APP_ROUTE_FILE.test(file) && appIdx !== -1 && appIdx < parts.length - 1) {
    const segs: string[] = [];
    for (const seg of parts.slice(appIdx + 1, -1)) {
      if (seg.startsWith("_")) return null; // private folder, opted out of routing
      if (/^\(.*\)$/.test(seg) || seg.startsWith("@")) continue; // route group or parallel slot
      segs.push(seg);
    }
    return { path: joinRoute(segs), methodFromExports: true };
  }
  const apiIdx = parts.findIndex((p, i) => p === "pages" && parts[i + 1] === "api");
  if (apiIdx !== -1 && apiIdx + 2 < parts.length && PAGES_API_FILE.test(file) && !file.endsWith(".d.ts")) {
    const stem = file.replace(PAGES_API_FILE, "");
    const segs = parts.slice(apiIdx + 1, -1);
    if (stem !== "index") segs.push(stem);
    return { path: joinRoute(segs), methodFromExports: false };
  }
  return null;
}
