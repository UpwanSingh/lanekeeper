// Which packages a repository builds and where their public entry points are (ADR 0037). npm: `package.json` with a
// name and not `private`, its `exports` (subpaths included; wildcard subpaths are skipped), else `source`, `types`,
// `typings`, `module`, `main`. An entry that points at a build output the repository doesn't hold is mapped back
// through the package's tsconfig `outDir` → `rootDir`; one that still doesn't resolve is dropped, never guessed.
// Python: `pyproject.toml` `[project] name`, whose top-level package (`<name>/__init__.py`, or under `src/`) is the
// entry. Its name is the import name (`acme-auth` → `acme_auth`), the name consumers write in `import`.
import { posix } from "node:path";
import { parse as parseToml } from "smol-toml";
import { parseJsonc } from "../changes/symbol-index.ts";
import { reportParseError } from "../parse/util.ts";

export interface BuiltPackage {
  /** npm package name, or the Python import name. */
  name: string;
  language: "ts" | "py";
  version?: string;
  /** The manifest it was read from. */
  manifest: string;
  /** Entry subpath ("." or "./server") and the repository file it resolves to. */
  entries: { entry: string; file: string }[];
}

/** `compilerOptions.outDir`/`rootDir` of the package's tsconfig, relative to the package's directory. */
export interface OutDirs {
  outDir?: string;
  rootDir?: string;
}

/** Conditions read from an `exports` target, in the order that leads back to source first. */
const CONDITIONS = ["source", "development", "types", "import", "module", "require", "node", "default"];
const FIELDS = ["source", "types", "typings", "module", "main"];
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/** Candidate targets of one `exports` value, most source-like first. */
function targets(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(targets);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return CONDITIONS.flatMap((c) => (c in record ? targets(record[c]) : []));
  }
  return [];
}

/** `exports` as subpath → value; a bare string or a conditions object is the "." entry. */
function subpaths(exports: unknown): [string, unknown][] {
  if (typeof exports === "string" || Array.isArray(exports)) return [[".", exports]];
  if (!exports || typeof exports !== "object") return [];
  const entries = Object.entries(exports as Record<string, unknown>);
  return entries.every(([k]) => k.startsWith(".")) ? entries : [[".", exports]];
}

/** The repository file a target resolves to: as written, or a build output mapped back to its source. */
function resolveTarget(dir: string, target: string, hasPath: (p: string) => boolean, out: OutDirs | null) {
  const path = posix.normalize(posix.join(dir, target));
  if (path.startsWith("..")) return null;
  const sourceLike = (p: string) => SOURCE_EXTENSIONS.some((e) => p.endsWith(e)) && !p.endsWith(".d.ts");
  if (sourceLike(path) && hasPath(path)) return path;
  if (!out?.outDir) return null;
  const outDir = posix.normalize(posix.join(dir, out.outDir));
  if (!path.startsWith(`${outDir}/`)) return null;
  const rootDir = posix.normalize(posix.join(dir, out.rootDir ?? "."));
  const stem = posix.join(rootDir, path.slice(outDir.length + 1)).replace(/\.d\.ts$|\.(m|c)?js$|\.jsx$/, "");
  for (const ext of [".ts", ".tsx", ".mts", ".cts"]) if (hasPath(stem + ext)) return stem + ext;
  return null;
}

/** The package a `package.json` describes, or null when it has no name, is private, or no entry resolves. */
export function npmPackage(
  manifest: string,
  text: string,
  hasPath: (path: string) => boolean,
  outDirs: OutDirs | null,
): BuiltPackage | null {
  const json = parseJsonc(text);
  if (!json || typeof json !== "object") return null;
  const pkg = json as Record<string, unknown>;
  if (typeof pkg.name !== "string" || !pkg.name || pkg.private === true) return null;
  const dir = posix.dirname(manifest) === "." ? "" : posix.dirname(manifest);
  const wanted: [string, string[]][] =
    pkg.exports !== undefined
      ? subpaths(pkg.exports)
          .filter(([sub]) => !sub.includes("*"))
          .map(([sub, value]) => [sub, targets(value)])
      : [[".", FIELDS.flatMap((f) => (typeof pkg[f] === "string" ? [pkg[f] as string] : []))]];
  const entries: BuiltPackage["entries"] = [];
  for (const [entry, candidates] of wanted) {
    for (const t of candidates) {
      const file = resolveTarget(dir, t, hasPath, outDirs);
      if (file) {
        entries.push({ entry, file });
        break;
      }
    }
  }
  if (entries.length === 0) return null;
  return {
    name: pkg.name,
    language: "ts",
    ...(typeof pkg.version === "string" ? { version: pkg.version } : {}),
    manifest,
    entries,
  };
}

/** `outDir` and `rootDir` from a tsconfig's text (jsonc), when it sets them. */
export function outDirsOf(text: string): OutDirs | null {
  const json = parseJsonc(text) as { compilerOptions?: { outDir?: unknown; rootDir?: unknown } } | null;
  const o = json?.compilerOptions;
  if (!o || typeof o.outDir !== "string") return null;
  return { outDir: o.outDir, ...(typeof o.rootDir === "string" ? { rootDir: o.rootDir } : {}) };
}

/** PEP 503 name to the import name a consumer writes: lower case, runs of `-`, `_`, `.` become `_`. */
export function pythonImportName(distribution: string): string {
  return distribution.toLowerCase().replace(/[-_.]+/g, "_");
}

/** The package a `pyproject.toml` describes, or null without `[project] name` or a top-level `__init__.py`. */
export function pythonPackage(
  manifest: string,
  text: string,
  hasPath: (path: string) => boolean,
): BuiltPackage | null {
  let toml: Record<string, unknown>;
  try {
    toml = parseToml(text) as Record<string, unknown>;
  } catch (err) {
    // An unreadable pyproject means no package from it.
    reportParseError(manifest, err);
    return null;
  }
  const project = toml.project as { name?: unknown; version?: unknown } | undefined;
  if (typeof project?.name !== "string" || !project.name) return null;
  const name = pythonImportName(project.name);
  const dir = posix.dirname(manifest) === "." ? "" : posix.dirname(manifest);
  const file = [posix.join(dir, name, "__init__.py"), posix.join(dir, "src", name, "__init__.py")].find(
    hasPath,
  );
  if (!file) return null;
  return {
    name,
    language: "py",
    ...(typeof project.version === "string" ? { version: project.version } : {}),
    manifest,
    entries: [{ entry: ".", file }],
  };
}
