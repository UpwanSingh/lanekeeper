// A repository's surface at its base commit (ADR 0037): the packages it builds with their public symbols, and its
// uses of declared packages from elsewhere, for the team service's R11. Reads through the parse cache (after the
// base index is built nearly every file is a hit), in bounded batches, so a large repository is never held in memory.
import { posix } from "node:path";
import {
  type ConsumerUse,
  type ProducedPackage,
  SURFACE_MAX_EXPORTS,
  SURFACE_MAX_USES,
} from "@lanekeeper/protocol";
import type { ChangeContext } from "../changes/index.ts";
import { includedPath } from "../changes/index.ts";
import { resolveModule } from "../changes/resolve.ts";
import { parseCached } from "../changes/symbol-index.ts";
import { catFileBatch, lsTree, type TreeEntry } from "../git/index.ts";
import { isAnalyzable, isSkippedPath } from "../parse/index.ts";
import { isSpecialPath } from "../parse/special.ts";
import type { ParsedFile } from "../parse/types.ts";
import { type BuiltPackage, npmPackage, outDirsOf, pythonPackage } from "./packages.ts";
import { publicSymbols } from "./public.ts";
import { declaredDependencies, UseCollector } from "./uses.ts";

export { type BuiltPackage, npmPackage, outDirsOf, pythonImportName, pythonPackage } from "./packages.ts";
export { exportsOf, publicSymbols } from "./public.ts";
export { type Declared, declaredDependencies, splitSpecifier, UseCollector } from "./uses.ts";

const BATCH = 2000;

export interface RepoSurfaceResult {
  produces: ProducedPackage[];
  consumes: ConsumerUse[];
  /** Public symbols or uses past the upload caps, left out (the newest-first order keeps the rest stable). */
  truncated: boolean;
}

/** Parses of `entries` at the base, cache first, in batches; `skipped` files are left out. */
async function* parsedFiles(ctx: ChangeContext, entries: readonly TreeEntry[]): AsyncGenerator<ParsedFile> {
  for (let b = 0; b < entries.length; b += BATCH) {
    const batch = entries.slice(b, b + BATCH);
    const missing = batch.filter((e) => !ctx.parseCache.get(e.path, e.oid));
    const blobs = missing.length
      ? await catFileBatch(
          ctx.repoRoot,
          missing.map((e) => e.oid),
        )
      : new Map();
    for (const e of batch) {
      const hit = ctx.parseCache.get(e.path, e.oid);
      const parsed =
        hit ??
        (blobs.get(e.oid)
          ? await parseCached(ctx.parseCache, e.path, e.oid, blobs.get(e.oid)!.content)
          : null);
      if (parsed && !parsed.skipped) yield parsed;
    }
  }
}

/** Files reachable from `start` through re-exports (and a Python package's relative imports), per the base index. */
function publicClosure(ctx: ChangeContext, start: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const queue = [...start];
  while (queue.length) {
    const path = queue.pop()!;
    if (seen.has(path)) continue;
    seen.add(path);
    const file = ctx.index.file(path);
    if (!file) continue;
    for (const decl of file.imports) {
      if (file.lang === "py" ? !decl.source.startsWith(".") : !decl.reexport) continue;
      const t = resolveModule(path, file.lang, decl.source, ctx.index);
      if (t.kind === "file" && !seen.has(t.path)) queue.push(t.path);
    }
  }
  return seen;
}

/** The repository's surface at `ctx.baseCommit`. */
export async function repoSurface(ctx: ChangeContext): Promise<RepoSurfaceResult> {
  const tree = await lsTree(ctx.repoRoot, ctx.baseCommit);
  const byPath = new Map(tree.map((e) => [e.path, e]));
  const hasPath = (p: string) => byPath.has(p);

  // Manifests and the tsconfigs beside them (for outDir → rootDir).
  const manifests = tree.filter(
    (e) => !isSkippedPath(e.path) && ["package.json", "pyproject.toml"].includes(posix.basename(e.path)),
  );
  const tsconfigs = manifests
    .map((m) => byPath.get(posix.join(posix.dirname(m.path), "tsconfig.json")))
    .filter((e): e is TreeEntry => !!e);
  const texts = await catFileBatch(
    ctx.repoRoot,
    [...manifests, ...tsconfigs].map((e) => e.oid),
  );
  const text = (e: TreeEntry | undefined) => (e ? (texts.get(e.oid)?.content ?? null) : null);
  const built: BuiltPackage[] = [];
  for (const m of manifests) {
    const content = text(m);
    if (content === null) continue;
    const pkg =
      posix.basename(m.path) === "package.json"
        ? npmPackage(
            m.path,
            content,
            hasPath,
            outDirsOf(text(byPath.get(posix.join(posix.dirname(m.path), "tsconfig.json"))) ?? "{}"),
          )
        : pythonPackage(m.path, content, hasPath);
    if (pkg) built.push(pkg);
  }

  const analyzable = tree.filter((e) => isAnalyzable(e.path) && includedPath(ctx.config, e.path));
  // Declared dependencies first (the manifests' parses), then one pass over the code for uses and public files.
  const special: ParsedFile[] = [];
  for await (const f of parsedFiles(
    ctx,
    analyzable.filter((e) => isSpecialPath(e.path)),
  ))
    special.push(f);
  const collector = new UseCollector(ctx.index, declaredDependencies(special));
  const closure = publicClosure(
    ctx,
    built.flatMap((p) => p.entries.map((e) => e.file)),
  );
  const kept = new Map<string, ParsedFile>();
  for await (const f of parsedFiles(
    ctx,
    analyzable.filter((e) => !isSpecialPath(e.path)),
  )) {
    collector.add(f);
    if (closure.has(f.path)) kept.set(f.path, f);
  }

  let truncated = false;
  let budget = SURFACE_MAX_EXPORTS;
  const produces: ProducedPackage[] = [];
  for (const pkg of built.sort((a, b) => a.manifest.localeCompare(b.manifest))) {
    const all = publicSymbols(pkg, (p) => kept.get(p), ctx.index);
    const symbols = all.slice(0, Math.max(0, budget));
    if (symbols.length < all.length) truncated = true;
    budget -= symbols.length;
    produces.push({
      name: pkg.name,
      language: pkg.language,
      ...(pkg.version ? { version: pkg.version } : {}),
      symbols,
    });
  }
  const allUses = collector.uses(new Set(built.map((p) => p.name)));
  if (allUses.length > SURFACE_MAX_USES) truncated = true;
  return { produces, consumes: allUses.slice(0, SURFACE_MAX_USES), truncated };
}
