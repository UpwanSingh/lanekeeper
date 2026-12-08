// The public symbols of a built package (ADR 0037): what its entry points export, following re-exports (barrels,
// `export * from`, a Python package's `from .x import y`) through repository files with the change model's resolver.
// A re-export from another package, or one the resolver can't follow, is dropped rather than guessed. Python names
// starting with `_` are private by convention and left out.
import type { PublicSymbol } from "@lanekeeper/protocol";
import { resolveModule } from "../changes/resolve.ts";
import type { IndexView } from "../changes/symbol-index.ts";
import type { ParsedFile, ParsedSymbol } from "../parse/types.ts";
import type { BuiltPackage } from "./packages.ts";

const MAX_HOPS = 5;

/** Name → symbol a module exports, its re-exports included. */
export function exportsOf(
  path: string,
  parsedOf: (path: string) => ParsedFile | undefined,
  view: IndexView,
  depth = 0,
  seen = new Set<string>(),
): Map<string, ParsedSymbol> {
  const out = new Map<string, ParsedSymbol>();
  const file = parsedOf(path);
  if (!file || depth > MAX_HOPS || seen.has(path)) return out;
  seen.add(path);
  const py = file.lang === "py";
  for (const s of file.symbols) {
    if (s.qualifiedName.includes(".")) continue;
    if (py ? !s.name.startsWith("_") : s.exported) out.set(s.name, s);
  }
  if (!py && file.defaultExport) {
    const d = file.symbols.find((s) => s.qualifiedName === file.defaultExport);
    if (d) out.set("default", d);
  }
  for (const decl of file.imports) {
    // TypeScript passes names on with `export … from`; a Python package with a relative import in its module.
    if (py ? !decl.source.startsWith(".") : !decl.reexport) continue;
    const target = resolveModule(path, file.lang as ParsedFile["lang"], decl.source, view);
    if (target.kind !== "file") continue;
    const theirs = exportsOf(target.path, parsedOf, view, depth + 1, new Set(seen));
    for (const b of decl.names) {
      if (b.imported === "*" && b.local === "*") {
        for (const [name, s] of theirs) if (name !== "default" && !out.has(name)) out.set(name, s);
        continue;
      }
      if (py && b.local.startsWith("_")) continue;
      const s = theirs.get(b.imported);
      if (s && !out.has(b.local)) out.set(b.local, s);
    }
  }
  return out;
}

/** Every public symbol of `pkg`, by entry, sorted by entry then name. */
export function publicSymbols(
  pkg: BuiltPackage,
  parsedOf: (path: string) => ParsedFile | undefined,
  view: IndexView,
): PublicSymbol[] {
  const out: PublicSymbol[] = [];
  for (const { entry, file } of pkg.entries)
    for (const [name, s] of exportsOf(file, parsedOf, view))
      out.push({
        name,
        id: s.id,
        kind: s.kind,
        entry,
        ...(s.arity ? { arity: s.arity } : {}),
        ...(s.shape ? { shape: s.shape } : {}),
      });
  return out.sort((a, b) => a.entry.localeCompare(b.entry) || a.name.localeCompare(b.name));
}
