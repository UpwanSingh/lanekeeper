// How a repository uses packages from elsewhere (ADR 0037): for each external import of a package its manifests
// declare (package.json dependencies, pyproject or requirements), the names it uses and how — call arity, keyword
// names, counts and up to 3 paths per name and kind of use. Imports of undeclared packages (the standard library,
// globals, typos) are left out, so the upload carries only what a producer in the org could build.
import { type ConsumerUse, SURFACE_MAX_PATHS } from "@lanekeeper/protocol";
import { resolveModule } from "../changes/resolve.ts";
import type { IndexView } from "../changes/symbol-index.ts";
import type { ParsedFile } from "../parse/types.ts";
import { pythonImportName } from "./packages.ts";

/** Declared dependencies: npm names, and Python import names (from distribution names), with their ranges. */
export interface Declared {
  npm: Map<string, string>;
  py: Map<string, string>;
}

/** Dependencies the parsed manifests declare. */
export function declaredDependencies(manifests: Iterable<ParsedFile>): Declared {
  const out: Declared = { npm: new Map(), py: new Map() };
  for (const m of manifests)
    for (const f of m.facts) {
      if (f.kind !== "dependency") continue;
      if (f.ecosystem === "npm" && !out.npm.has(f.name)) out.npm.set(f.name, f.version);
      if (f.ecosystem === "pypi") {
        const name = pythonImportName(f.name);
        if (!out.py.has(name)) out.py.set(name, f.version);
      }
    }
  return out;
}

/** Package and entry subpath of an import specifier: "@acme/auth/server" → ["@acme/auth", "./server"]. */
export function splitSpecifier(source: string, py: boolean): [string, string] | null {
  if (py) {
    if (source.startsWith(".")) return null;
    const [top, ...rest] = source.split(".");
    return top ? [top, rest.length ? `./${rest.join("/")}` : "."] : null;
  }
  if (source.startsWith(".") || source.startsWith("/") || /^[a-z]+:/i.test(source)) return null;
  const parts = source.split("/");
  const n = source.startsWith("@") ? 2 : 1;
  if (parts.length < n || parts.slice(0, n).some((p) => !p)) return null;
  const rest = parts.slice(n);
  return [parts.slice(0, n).join("/"), rest.length ? `./${rest.join("/")}` : "."];
}

interface Acc {
  use: ConsumerUse;
  paths: Set<string>;
  keywords: Set<string>;
}

/** Aggregates external uses across `files`; returns them sorted by package, entry, symbol and usage. */
export class UseCollector {
  private readonly acc = new Map<string, Acc>();
  private readonly view: IndexView;
  private readonly declared: Declared;

  constructor(view: IndexView, declared: Declared) {
    this.view = view;
    this.declared = declared;
  }

  add(file: ParsedFile): void {
    if (file.lang === "special" || !["ts", "tsx", "js", "py"].includes(file.lang)) return;
    const py = file.lang === "py";
    for (const decl of file.imports) {
      if (decl.reexport) continue;
      if (resolveModule(file.path, file.lang, decl.source, this.view).kind !== "external") continue;
      const split = splitSpecifier(decl.source, py);
      if (!split) continue;
      const [pkg, entry] = split;
      const range = (py ? this.declared.py : this.declared.npm).get(pkg);
      if (range === undefined) continue;
      for (const b of decl.names) {
        const namespace = b.imported === "*";
        for (const r of file.refs) {
          const symbol = namespace
            ? r.qualifier === b.local
              ? r.name
              : null
            : !r.qualifier && r.name === b.local
              ? b.imported
              : null;
          if (!symbol) continue;
          this.record(pkg, entry, symbol, r.kind, file.path, range, r.argCount, r.keywords, py);
        }
      }
    }
  }

  private record(
    pkg: string,
    entry: string,
    symbol: string,
    usage: ConsumerUse["usage"],
    path: string,
    range: string,
    argCount: number | undefined,
    keywords: string[] | undefined,
    py: boolean,
  ): void {
    const key = `${pkg}\0${entry}\0${symbol}\0${usage}`;
    let a = this.acc.get(key);
    if (!a) {
      a = {
        use: { package: pkg, entry, symbol, usage, count: 0, paths: [], ...(range ? { range } : {}) },
        paths: new Set(),
        keywords: new Set(),
      };
      this.acc.set(key, a);
    }
    a.use.count++;
    if (a.paths.size < SURFACE_MAX_PATHS) a.paths.add(path);
    if (argCount !== undefined)
      a.use.argCounts = a.use.argCounts
        ? { min: Math.min(a.use.argCounts.min, argCount), max: Math.max(a.use.argCounts.max, argCount) }
        : { min: argCount, max: argCount };
    // Python: how many of them came by position, for R11's required-parameter test.
    if (py && argCount !== undefined) {
      const n = argCount - (keywords?.length ?? 0);
      a.use.positional = a.use.positional
        ? { min: Math.min(a.use.positional.min, n), max: Math.max(a.use.positional.max, n) }
        : { min: n, max: n };
    }
    for (const k of keywords ?? []) if (a.keywords.size < 50) a.keywords.add(k);
  }

  /** The uses, minus those of packages in `except` (the repository's own). */
  uses(except: ReadonlySet<string> = new Set()): ConsumerUse[] {
    return [...this.acc.values()]
      .filter((a) => !except.has(a.use.package))
      .map((a) => ({
        ...a.use,
        paths: [...a.paths].sort(),
        ...(a.keywords.size ? { keywords: [...a.keywords].sort() } : {}),
      }))
      .sort(
        (x, y) =>
          x.package.localeCompare(y.package) ||
          x.entry.localeCompare(y.entry) ||
          x.symbol.localeCompare(y.symbol) ||
          x.usage.localeCompare(y.usage),
      );
  }
}
