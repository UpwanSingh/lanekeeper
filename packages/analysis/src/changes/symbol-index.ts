import { parseSymbolId } from "@lanekeeper/protocol";
import { z } from "zod";
import { catFileBatch, lsTree } from "../git/index.ts";
import { isAnalyzable, type ParsedFile, parseFile } from "../parse/index.ts";
import { reportParseError } from "../parse/util.ts";

const INDEX_BATCH = 2000;

/** What the index keeps per file: enough to resolve names and follow re-exports, nothing more. */
export interface IndexedFile {
  path: string;
  lang: ParsedFile["lang"];
  /** Top-level and member symbol ids by qualified name. */
  symbols: Map<string, string>;
  imports: ParsedFile["imports"];
  defaultExport?: string;
  /** Names the file declares or reads that aren't code symbols: dependencies, environment variables, route paths. */
  names?: { deps?: string[]; env?: string[]; routes?: string[] };
}

/** Parse results by (path, content key); the daemon backs this with SQLite. */
export interface ParseCache {
  get(path: string, key: string): ParsedFile | undefined;
  set(path: string, key: string, parsed: ParsedFile): void;
}

export class MemoryParseCache implements ParseCache {
  private readonly map = new Map<string, ParsedFile>();
  private readonly limit: number;

  constructor(limit = 20_000) {
    this.limit = limit;
  }

  get(path: string, key: string): ParsedFile | undefined {
    return this.map.get(`${path}\0${key}`);
  }

  set(path: string, key: string, parsed: ParsedFile): void {
    if (this.map.size >= this.limit) this.map.delete(this.map.keys().next().value!);
    this.map.set(`${path}\0${key}`, parsed);
  }
}

export async function parseCached(
  cache: ParseCache,
  path: string,
  key: string,
  content: string,
): Promise<ParsedFile> {
  const hit = cache.get(path, key);
  if (hit) return hit;
  const parsed = await parseFile(path, content);
  cache.set(path, key, parsed);
  return parsed;
}

export function toIndexed(parsed: ParsedFile): IndexedFile {
  const file: IndexedFile = {
    path: parsed.path,
    lang: parsed.lang,
    symbols: new Map(parsed.symbols.map((s) => [s.qualifiedName, s.id])),
    imports: parsed.imports,
  };
  if (parsed.defaultExport) file.defaultExport = parsed.defaultExport;
  const deps = parsed.facts.flatMap((f) => (f.kind === "dependency" ? [f.name] : []));
  const env = [
    ...parsed.facts.flatMap((f) => (f.kind === "env" ? [f.name] : [])),
    ...parsed.envReads.map((e) => e.name),
  ];
  const routes = parsed.routes.map((r) => r.path);
  if (deps.length || env.length || routes.length)
    file.names = {
      ...(deps.length ? { deps: [...new Set(deps)] } : {}),
      ...(env.length ? { env: [...new Set(env)] } : {}),
      ...(routes.length ? { routes: [...new Set(routes)] } : {}),
    };
  return file;
}

/** Read access used by reference resolution: the base index, optionally overlaid with one lane's files. */
export interface IndexView {
  hasPath(path: string): boolean;
  file(path: string): IndexedFile | undefined;
  /** Ids of top-level (non-member) symbols with this name anywhere in the repo. */
  lookupName(name: string): string[];
  readonly tsconfig: TsPaths | null;
}

export interface TsPaths {
  baseUrl: string;
  paths: [pattern: string, targets: string[]][];
}

function addName(byName: Map<string, Set<string>>, file: IndexedFile): void {
  for (const [qualified, id] of file.symbols) {
    if (qualified.includes(".")) continue;
    let set = byName.get(qualified);
    if (!set) {
      set = new Set();
      byName.set(qualified, set);
    }
    set.add(id);
  }
}

/** Repo-wide symbol index at one commit, built once per base and shared by every lane. */
export class SymbolIndex implements IndexView {
  readonly files = new Map<string, IndexedFile>();
  readonly paths = new Set<string>();
  private readonly byName = new Map<string, Set<string>>();
  /** Files by dependency name (lower case), environment variable and route path (as written), for the planner. */
  private readonly byDep = new Map<string, Set<string>>();
  private readonly byEnv = new Map<string, Set<string>>();
  private readonly byRoute = new Map<string, Set<string>>();
  tsconfig: TsPaths | null = null;

  add(file: IndexedFile): void {
    this.files.set(file.path, file);
    this.paths.add(file.path);
    addName(this.byName, file);
    const into = (map: Map<string, Set<string>>, key: string) => {
      const set = map.get(key) ?? new Set<string>();
      set.add(file.path);
      map.set(key, set);
    };
    for (const d of file.names?.deps ?? []) into(this.byDep, d.toLowerCase());
    for (const e of file.names?.env ?? []) into(this.byEnv, e);
    for (const r of file.names?.routes ?? []) into(this.byRoute, r);
  }

  /** Files that declare dependency `name` (manifests), compared case-insensitively. */
  filesWithDependency(name: string): string[] {
    return [...(this.byDep.get(name.toLowerCase()) ?? [])];
  }

  /** Files that define or read environment variable `name`. */
  filesWithEnv(name: string): string[] {
    return [...(this.byEnv.get(name) ?? [])];
  }

  /** Every route path declared in the repo, with the files declaring it (callers normalize and compare). */
  routes(): ReadonlyMap<string, ReadonlySet<string>> {
    return this.byRoute;
  }

  hasPath(path: string): boolean {
    return this.paths.has(path);
  }

  file(path: string): IndexedFile | undefined {
    return this.files.get(path);
  }

  lookupName(name: string): string[] {
    return [...(this.byName.get(name) ?? [])];
  }

  /** A view of the index as seen from one lane: its changed files replace or remove base entries. */
  overlay(changed: ReadonlyMap<string, IndexedFile | null>): IndexView {
    const base = this;
    const own = new Map<string, Set<string>>();
    for (const f of changed.values()) if (f) addName(own, f);
    return {
      tsconfig: base.tsconfig,
      hasPath: (path) => (changed.has(path) ? changed.get(path) !== null : base.paths.has(path)),
      file: (path) => (changed.has(path) ? (changed.get(path) ?? undefined) : base.files.get(path)),
      lookupName(name) {
        const ids = base.lookupName(name).filter((id) => {
          const file = parseSymbolId(id)?.file;
          return file === undefined || !changed.has(file);
        });
        return [...ids, ...(own.get(name) ?? [])];
      },
    };
  }
}

/** Strips comments and trailing commas from tsconfig-style JSONC. */
export function parseJsonc(text: string): unknown {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (ch === "\\") out += text[++i] ?? "";
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (ch === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i < 0) break;
      i++;
    } else out += ch;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

const TsconfigSchema = z.object({
  compilerOptions: z
    .object({
      baseUrl: z.string().optional(),
      paths: z.record(z.string(), z.array(z.string())).optional(),
    })
    .optional(),
});

function readTsPaths(text: string): TsPaths | null {
  try {
    const opts = TsconfigSchema.parse(parseJsonc(text)).compilerOptions ?? {};
    const baseUrl = (opts.baseUrl ?? "").replace(/^\.\/?/, "").replace(/\/$/, "");
    const paths = Object.entries(opts.paths ?? {});
    return opts.baseUrl !== undefined || paths.length ? { baseUrl, paths } : null;
  } catch (err) {
    // A tsconfig we can't read only means path aliases won't resolve; imports through them are skipped.
    reportParseError("tsconfig.json", err);
    return null;
  }
}

/** Parses every analyzable file at `commit` into an index (cached per blob, so re-indexing is incremental). */
export async function buildSymbolIndex(
  cwd: string,
  commit: string,
  cache: ParseCache,
  include: (path: string) => boolean = () => true,
): Promise<SymbolIndex> {
  const index = new SymbolIndex();
  const entries = await lsTree(cwd, commit);
  for (const e of entries) index.paths.add(e.path);
  const wanted = entries.filter((e) => isAnalyzable(e.path) && include(e.path));
  // One cache read per file (each is a row read and a JSON parse with the SQLite cache): undefined = not cached,
  // null = cached but skipped. Files are added in tree order once all are known.
  const indexed = wanted.map((e): IndexedFile | null | undefined => {
    const hit = cache.get(e.path, e.oid);
    return hit && (hit.skipped ? null : toIndexed(hit));
  });
  // Read missing blobs in bounded batches so a large monorepo never holds every file in memory at once.
  const missing = wanted.flatMap((e, i) => (indexed[i] === undefined ? [{ e, i }] : []));
  for (let b = 0; b < missing.length; b += INDEX_BATCH) {
    const batch = missing.slice(b, b + INDEX_BATCH);
    const blobs = await catFileBatch(
      cwd,
      batch.map(({ e }) => e.oid),
    );
    for (const { e, i } of batch) {
      const blob = blobs.get(e.oid);
      if (!blob) continue;
      const parsed = await parseCached(cache, e.path, e.oid, blob.content);
      indexed[i] = parsed.skipped ? null : toIndexed(parsed);
    }
  }
  for (const f of indexed) if (f) index.add(f);
  const tsconfig = entries.find((e) => e.path === "tsconfig.json");
  if (tsconfig) {
    const blob = (await catFileBatch(cwd, [tsconfig.oid])).get(tsconfig.oid);
    if (blob) index.tsconfig = readTsPaths(blob.content);
  }
  return index;
}
