import type { ImportDecl } from "./types.js";

/** A set of repo-relative paths; `has` must be O(1). */
export interface FileIndex {
  has(path: string): boolean;
}

export interface TsPathsConfig {
  baseUrl?: string;
  paths?: Record<string, string[]>;
  /** Directory of the tsconfig (repo-relative, "" for root). */
  dir: string;
}

const TS_EXTS = [".ts", ".tsx", ".d.ts", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];

export function normalizePath(p: string): string {
  const parts: string[] = [];
  for (const seg of p.replace(/\\/g, "/").split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts.join("/");
}

export function dirnameOf(p: string): string {
  const i = p.lastIndexOf("/");
  return i === -1 ? "" : p.slice(0, i);
}

function probeFile(base: string, index: FileIndex): string | null {
  // exact (with extension) first; then strip a JS extension and try TS siblings (`./x.js` → `x.ts`)
  if (index.has(base)) return base;
  const stripped = base.replace(/\.(js|jsx|mjs|cjs)$/, "");
  for (const ext of TS_EXTS) {
    if (index.has(stripped + ext)) return stripped + ext;
    if (index.has(base + ext)) return base + ext;
  }
  for (const ext of TS_EXTS) {
    if (index.has(`${base}/index${ext}`)) return `${base}/index${ext}`;
  }
  return null;
}

/**
 * Resolve a TS/JS import specifier from `fromFile` to a repo-relative path, or null for externals/unresolvable.
 * Supports relative imports, `tsconfig` `paths`/`baseUrl`; bare specifiers are external (PLAN §8).
 */
export function resolveTsModule(
  fromFile: string,
  specifier: string,
  index: FileIndex,
  tsconfig?: TsPathsConfig,
): string | null {
  if (specifier.startsWith(".")) {
    return probeFile(normalizePath(`${dirnameOf(fromFile)}/${specifier}`), index);
  }
  if (specifier.startsWith("/")) return probeFile(normalizePath(specifier), index);
  if (!tsconfig) return null;
  const root = tsconfig.dir;
  const baseUrl = tsconfig.baseUrl ? normalizePath(`${root}/${tsconfig.baseUrl}`) : root;
  if (tsconfig.paths) {
    for (const [pattern, targets] of Object.entries(tsconfig.paths)) {
      const star = pattern.indexOf("*");
      let rest: string | null = null;
      if (star === -1) {
        if (pattern === specifier) rest = "";
      } else {
        const pre = pattern.slice(0, star);
        const post = pattern.slice(star + 1);
        if (
          specifier.startsWith(pre) &&
          specifier.endsWith(post) &&
          specifier.length >= pre.length + post.length
        ) {
          rest = specifier.slice(pre.length, specifier.length - post.length);
        }
      }
      if (rest === null) continue;
      for (const t of targets) {
        const candidate = normalizePath(`${baseUrl}/${t.replace("*", rest)}`);
        const hit = probeFile(candidate, index);
        if (hit) return hit;
      }
    }
  }
  if (tsconfig.baseUrl) {
    const hit = probeFile(normalizePath(`${baseUrl}/${specifier}`), index);
    if (hit) return hit;
  }
  return null;
}

/**
 * Resolve a Python import to a repo-relative module file. `roots` are import roots (repo root, `src/`, …).
 * Returns the module file (`pkg/mod.py` or `pkg/mod/__init__.py`), or null for third-party modules.
 */
export function resolvePyModule(
  fromFile: string,
  imp: ImportDecl,
  index: FileIndex,
  roots: readonly string[] = ["", "src"],
): string | null {
  const modParts = imp.module ? imp.module.split(".") : [];
  const tryPath = (dir: string, parts: string[]): string | null => {
    const base = normalizePath([dir, ...parts].filter((p) => p !== "").join("/"));
    if (parts.length > 0 && index.has(`${base}.py`)) return `${base}.py`;
    if (index.has(`${base}/__init__.py`)) return `${base}/__init__.py`;
    return null;
  };
  if (imp.relativeLevel > 0) {
    let dir = dirnameOf(fromFile);
    for (let i = 1; i < imp.relativeLevel; i++) dir = dirnameOf(dir);
    // `from . import name` → name may itself be a module
    if (imp.importedName !== "*") {
      const sub = tryPath(dir, [...modParts, imp.importedName]);
      if (sub) return sub;
    }
    return tryPath(dir, modParts);
  }
  for (const root of roots) {
    // `from pkg.sub import thing`: prefer the submodule file when it exists, else the package itself
    if (imp.importedName !== "*" && modParts.length > 0) {
      const sub = tryPath(root, [...modParts, imp.importedName]);
      if (sub) return sub;
    }
    const hit = tryPath(root, modParts);
    if (hit) return hit;
  }
  return null;
}

/** Detect Python import roots from the file index (`src/` layout, `pyproject.toml`). */
export function pythonRoots(index: FileIndex & { paths?: Iterable<string> }): string[] {
  const roots = [""];
  if (index.has("src/__init__.py") || index.has("pyproject.toml") || index.has("setup.py")) roots.push("src");
  return roots;
}
