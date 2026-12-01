// Where a symbol is used on the base branch, for blast-radius triage (PLAN-V3.md F1): the known users a breaking
// change would hit. Only files that import the symbol's module (directly or through re-exporting barrels) are
// read, and their parses come from the cache, so the cost follows the change, not the size of the repository.
import { parseSymbolId } from "@lanekeeper/protocol";
import { catFileBatch, lsTree } from "../git/index.ts";
import { resolveAll } from "./file-changes.ts";
import type { ChangeContext } from "./index.ts";
import { resolveModule } from "./resolve.ts";
import { parseCached } from "./symbol-index.ts";

/** Re-export hops followed from a symbol's module to the barrels that pass it on. */
const BARREL_HOPS = 4;
/** Files read at most per call; past it the uses found so far are returned (they're a lower bound). */
export const MAX_BASE_USE_FILES = 2_000;

/** Uses of each symbol on the base branch (file and line), in file then line order; ids it can't read are left out. */
export async function baseUses(
  ctx: ChangeContext,
  symbolIds: readonly string[],
): Promise<Map<string, { file: string; line: number }[]>> {
  const out = new Map<string, { file: string; line: number }[]>();
  const modules = new Set<string>();
  for (const id of symbolIds) {
    const parsed = parseSymbolId(id);
    if (!parsed) continue;
    out.set(id, []);
    modules.add(parsed.file);
  }
  if (modules.size === 0) return out;

  const files = [...ctx.index.files.values()];
  const target = (from: (typeof files)[number], source: string) => {
    const t = resolveModule(from.path, from.lang, source, ctx.index);
    return t.kind === "file" ? t.path : null;
  };
  // Barrels that re-export from a wanted module are wanted too: their importers can reach the symbol through them.
  for (let hop = 0; hop < BARREL_HOPS; hop++) {
    const before = modules.size;
    for (const f of files)
      if (!modules.has(f.path) && f.imports.some((i) => i.reexport && modules.has(target(f, i.source) ?? "")))
        modules.add(f.path);
    if (modules.size === before) break;
  }
  const readers = files
    .filter((f) => f.imports.some((i) => !i.reexport && modules.has(target(f, i.source) ?? "")))
    .map((f) => f.path)
    .sort()
    .slice(0, MAX_BASE_USE_FILES);
  if (readers.length === 0) return out;

  const oids = new Map((await lsTree(ctx.repoRoot, ctx.baseCommit)).map((e) => [e.path, e.oid]));
  const blobs = await catFileBatch(
    ctx.repoRoot,
    readers.flatMap((p) => (oids.has(p) ? [oids.get(p)!] : [])),
  );
  for (const path of readers) {
    const oid = oids.get(path);
    const blob = oid ? blobs.get(oid) : undefined;
    if (!oid || !blob) continue;
    const parsed = await parseCached(ctx.parseCache, path, oid, blob.content);
    if (parsed.skipped) continue;
    for (const r of resolveAll("base", path, parsed, ctx.index)) {
      const list = r.resolved ? out.get(r.resolved) : undefined;
      if (list) list.push({ file: path, line: r.line });
    }
  }
  for (const list of out.values()) list.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  return out;
}
