import { posix } from "node:path";
import { parseSymbolId } from "@lanekeeper/protocol";
import type { ImportDecl, ParsedFile, RawRef } from "../parse/index.ts";
import type { IndexedFile, IndexView } from "./symbol-index.ts";

const TS_EXTENSIONS = [".ts", ".tsx", ".d.ts", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
const JS_TO_TS: Record<string, string[]> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

/** Result of resolving a module specifier: a repo file, an external package, or an internal miss. */
export type ModuleTarget = { kind: "file"; path: string } | { kind: "external" } | { kind: "missing" };

function firstExisting(view: IndexView, candidates: string[]): string | null {
  for (const c of candidates) if (view.hasPath(c)) return c;
  return null;
}

function tsCandidates(base: string): string[] {
  const out = [base];
  const ext = posix.extname(base);
  for (const alt of JS_TO_TS[ext] ?? []) out.push(base.slice(0, -ext.length) + alt);
  for (const e of TS_EXTENSIONS) out.push(base + e);
  for (const e of TS_EXTENSIONS) out.push(`${base}/index${e}`);
  return out;
}

function resolveTs(from: string, source: string, view: IndexView): ModuleTarget {
  if (source.startsWith(".")) {
    const hit = firstExisting(view, tsCandidates(posix.normalize(posix.join(posix.dirname(from), source))));
    return hit ? { kind: "file", path: hit } : { kind: "missing" };
  }
  const ts = view.tsconfig;
  if (ts) {
    for (const [pattern, targets] of ts.paths) {
      const star = pattern.indexOf("*");
      const prefix = star < 0 ? pattern : pattern.slice(0, star);
      const suffix = star < 0 ? "" : pattern.slice(star + 1);
      const matches = star < 0 ? source === pattern : source.startsWith(prefix) && source.endsWith(suffix);
      if (!matches) continue;
      const captured = star < 0 ? "" : source.slice(prefix.length, source.length - suffix.length);
      for (const target of targets) {
        const rel = posix.normalize(posix.join(ts.baseUrl, target.replace("*", captured)));
        const hit = firstExisting(view, tsCandidates(rel));
        if (hit) return { kind: "file", path: hit };
      }
      return { kind: "missing" };
    }
    const viaBase = firstExisting(view, tsCandidates(posix.normalize(posix.join(ts.baseUrl, source))));
    if (viaBase) return { kind: "file", path: viaBase };
  }
  return { kind: "external" };
}

function pyModuleFile(view: IndexView, dir: string, dotted: string): string | null {
  const rel = dotted ? posix.join(dir, ...dotted.split(".")) : dir;
  return firstExisting(view, [`${rel}.py`, `${rel}.pyi`, `${rel}/__init__.py`]);
}

/**
 * Directories an absolute Python import may be rooted at: the repo root, `src/`, then each ancestor of the
 * importing file from the top down, since projects often keep their package below the root (backend/app/…)
 * and run with that directory on sys.path.
 */
function pyRoots(from: string): string[] {
  const roots = ["", "src"];
  const parts = posix.dirname(from).split("/");
  for (let i = 1; i <= parts.length; i++) {
    const dir = parts.slice(0, i).join("/");
    if (dir !== "." && dir !== "src") roots.push(dir);
  }
  return roots;
}

function resolvePy(from: string, source: string, view: IndexView): ModuleTarget {
  const dots = /^\.*/.exec(source)![0].length;
  if (dots > 0) {
    let dir = posix.dirname(from);
    for (let i = 1; i < dots; i++) dir = posix.dirname(dir);
    const hit = pyModuleFile(view, dir === "." ? "" : dir, source.slice(dots));
    return hit ? { kind: "file", path: hit } : { kind: "missing" };
  }
  for (const root of pyRoots(from)) {
    const hit = pyModuleFile(view, root, source);
    if (hit) return { kind: "file", path: hit };
  }
  return { kind: "external" };
}

export function resolveModule(
  from: string,
  lang: ParsedFile["lang"],
  source: string,
  view: IndexView,
): ModuleTarget {
  if (lang === "py") return resolvePy(from, source, view);
  if (lang === "ts" || lang === "tsx" || lang === "js") return resolveTs(from, source, view);
  return { kind: "external" };
}

/**
 * Id of the symbol `name` exported by module `path`, following re-exports (`export … from`, barrels, and
 * Python package `__init__` imports) up to a few hops.
 */
export function findExport(path: string, name: string, view: IndexView, depth = 0): string | null {
  const file = view.file(path);
  if (!file || depth > 5) return null;
  const qualified = name === "default" ? (file.defaultExport ?? "default") : name;
  const own = file.symbols.get(qualified);
  if (own) return own;
  for (const decl of file.imports) {
    if (file.lang !== "py" && !decl.reexport) continue;
    for (const binding of decl.names) {
      const viaStar = binding.local === "*" && binding.imported === "*";
      if (!viaStar && binding.local !== name) continue;
      const target = resolveModule(path, file.lang, decl.source, view);
      if (target.kind !== "file") continue;
      const found = findExport(target.path, viaStar ? name : binding.imported, view, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

export interface Resolution {
  resolved?: string;
  confidence: number;
}

function importsByLocal(file: ParsedFile): Map<string, { decl: ImportDecl; imported: string }> {
  const map = new Map<string, { decl: ImportDecl; imported: string }>();
  for (const decl of file.imports) {
    if (decl.reexport) continue;
    for (const b of decl.names) if (b.local !== "*") map.set(b.local, { decl, imported: b.imported });
  }
  return map;
}

/** Resolves references of one parsed file; build once per file, call per reference. */
export function referenceResolver(file: ParsedFile, view: IndexView): (ref: RawRef) => Resolution | null {
  const imports = importsByLocal(file);
  const own: IndexedFile | undefined = view.file(file.path);
  const ownSymbols = new Map(file.symbols.map((s) => [s.qualifiedName, s.id]));
  const ownSymbol = (qualified: string) => ownSymbols.get(qualified) ?? own?.symbols.get(qualified) ?? null;
  const star = file.imports.filter(
    (d) => !d.reexport && d.names.some((b) => b.local === "*" && b.imported === "*"),
  );
  const module = (source: string) => resolveModule(file.path, file.lang, source, view);

  /**
   * Python `from app import dates` may name a submodule (app/dates.py) rather than a symbol of app/__init__.py;
   * then `dates.x` resolves like `import app.dates as dates`.
   */
  const pythonSubmodule = (imp: { decl: ImportDecl; imported: string }) => {
    if (file.lang !== "py" || imp.imported === "*") return null;
    const pkg = module(imp.decl.source);
    if (pkg.kind === "file" && findExport(pkg.path, imp.imported, view)) return null;
    const source = /^\.+$/.test(imp.decl.source)
      ? `${imp.decl.source}${imp.imported}`
      : `${imp.decl.source}.${imp.imported}`;
    return module(source).kind === "file" ? { decl: { ...imp.decl, source }, imported: "*" } : null;
  };

  const viaImport = (local: string, member?: string): Resolution | null | undefined => {
    const found = imports.get(local);
    if (!found) return undefined;
    const imp = pythonSubmodule(found) ?? found;
    const target = module(imp.decl.source);
    if (target.kind !== "file") return null;
    if (imp.imported === "*") {
      if (!member) return null;
      const id = findExport(target.path, member, view);
      return id ? { resolved: id, confidence: 0.95 } : null;
    }
    const id = findExport(target.path, imp.imported, view);
    if (!id) return null;
    if (!member) return { resolved: id, confidence: 0.95 };
    // `Class.staticMember` on an imported class, looked up in the file that defines the class.
    const at = parseSymbolId(id);
    const memberId = at ? view.file(at.file)?.symbols.get(`${at.qualifiedName}.${member}`) : undefined;
    return memberId ? { resolved: memberId, confidence: 0.95 } : null;
  };

  return (ref) => {
    if (ref.qualifier !== undefined) {
      const q = ref.qualifier;
      if (q === "this" || q === "self" || q === "cls") {
        const cls = ref.enclosing?.split(".").slice(0, -1).join(".");
        const id = cls ? ownSymbol(`${cls}.${ref.name}`) : null;
        return id ? { resolved: id, confidence: 0.95 } : null;
      }
      const imported = viaImport(q, ref.name);
      if (imported !== undefined) return imported;
      const local = ownSymbol(`${q}.${ref.name}`);
      return local ? { resolved: local, confidence: 0.95 } : null;
    }
    if (ref.member) return null;
    const imported = viaImport(ref.name);
    if (imported !== undefined) return imported;
    const local = ownSymbol(ref.name);
    if (local) return { resolved: local, confidence: 0.95 };
    for (const decl of star) {
      const target = module(decl.source);
      const id = target.kind === "file" ? findExport(target.path, ref.name, view) : null;
      if (id) return { resolved: id, confidence: 0.95 };
    }
    // In ES modules and Python a bare name that isn't defined or imported can't come from another file, so
    // only scripts (no imports or exports) and package-scoped languages (Go, Java, …) fall back to names.
    if (!guessesBareNames(file)) return null;
    const candidates = view
      .lookupName(ref.name)
      .filter((id) => id.startsWith(`${file.lang}:`) || sameFamily(file.lang, id));
    if (candidates.length === 1) return { resolved: candidates[0]!, confidence: 0.8 };
    if (candidates.length > 1) return { confidence: 0.4 };
    return null;
  };
}

function guessesBareNames(file: ParsedFile): boolean {
  if (file.lang === "ts" || file.lang === "tsx" || file.lang === "py") return false;
  if (file.lang === "js") return file.imports.length === 0 && !file.symbols.some((s) => s.exported);
  return true;
}

/** TS, TSX and JS import each other freely; other languages only resolve within themselves. */
const JS_FAMILY = new Set(["ts", "tsx", "js"]);

function sameFamily(lang: ParsedFile["lang"], id: string): boolean {
  return JS_FAMILY.has(lang) && JS_FAMILY.has(id.slice(0, id.indexOf(":")));
}
