import { type LanguageId, type SymbolDef, symbolId } from "@lanekeeper/protocol";
import type { Tree } from "web-tree-sitter";
import { PythonAdapter } from "./adapters/python.js";
import { TierTwoAdapter } from "./adapters/tier2.js";
import type { LanguageAdapter } from "./adapters/types.js";
import { TypeScriptAdapter } from "./adapters/typescript.js";
import { languageForPath } from "./languages.js";
import { hashText } from "./normalize.js";
import { languageAvailable, parseText } from "./runtime.js";
import { extractFileSpecials } from "./specials.js";
import type { ParsedFile, RawReference, SymbolDraft } from "./types.js";

export const MAX_FILE_BYTES = 1024 * 1024;

/** Directories never parsed (PLAN §8), in addition to anything .gitignore excludes. */
export const IGNORED_DIR_RE =
  /(^|\/)(node_modules|dist|build|out|\.next|\.nuxt|\.svelte-kit|vendor|__pycache__|\.venv|venv|target|\.turbo|coverage|\.git)(\/|$)/;

export function isIgnoredPath(path: string): boolean {
  return IGNORED_DIR_RE.test(path) || /\.min\.(js|css)$/.test(path) || /\.(generated|gen)\.\w+$/.test(path);
}

/** Heuristic binary detection: NUL byte in the first 8 KB. */
export function looksBinary(content: string | Uint8Array): boolean {
  if (typeof content === "string") return content.slice(0, 8192).includes("\0");
  const n = Math.min(content.length, 8192);
  for (let i = 0; i < n; i++) if (content[i] === 0) return true;
  return false;
}

const adapters = new Map<LanguageId, LanguageAdapter>();
function adapterFor(lang: LanguageId): LanguageAdapter {
  let a = adapters.get(lang);
  if (!a) {
    if (lang === "ts" || lang === "tsx" || lang === "js") a = new TypeScriptAdapter(lang);
    else if (lang === "py") a = new PythonAdapter();
    else a = new TierTwoAdapter(lang);
    adapters.set(lang, a);
  }
  return a;
}

function finalizeSymbols(
  lang: LanguageId,
  path: string,
  drafts: SymbolDraft[],
  keepSignatureText: boolean,
): SymbolDef[] {
  const seen = new Map<string, number>();
  return drafts.map((d) => {
    let id = symbolId(lang, path, d.qualifiedName);
    // overloads / re-declarations: disambiguate deterministically by order
    const n = seen.get(id) ?? 0;
    seen.set(id, n + 1);
    if (n > 0) id = `${id}~${n}`;
    const def: SymbolDef = {
      id,
      kind: d.kind,
      name: d.name,
      qualifiedName: d.qualifiedName,
      file: path,
      range: { startLine: d.startLine, endLine: d.endLine },
      exported: d.exported,
      signatureHash: hashText(d.signatureText),
      bodyHash: hashText(d.bodyText),
    };
    if (keepSignatureText) def.signatureText = d.signatureText;
    return def;
  });
}

/** Innermost symbol whose range contains `line` (symbols are nested; pick the smallest range). */
export function enclosingSymbol(symbols: readonly SymbolDef[], line: number): SymbolDef | null {
  let best: SymbolDef | null = null;
  for (const s of symbols) {
    if (line < s.range.startLine || line > s.range.endLine) continue;
    if (!best || s.range.endLine - s.range.startLine < best.range.endLine - best.range.startLine) best = s;
  }
  return best;
}

export interface ParseOptions {
  /** Keep normalized signature text on symbols (local only; never synced). Default true. */
  keepSignatureText?: boolean;
}

function empty(path: string, lang: LanguageId | null, skipped?: ParsedFile["skipped"]): ParsedFile {
  const f: ParsedFile = {
    path,
    lang,
    symbols: [],
    references: [],
    imports: [],
    specials: [],
    hasErrors: false,
  };
  if (skipped) f.skipped = skipped;
  return f;
}

/**
 * Parse one file's content: symbols, references, imports and specials. Never throws for unsupported or
 * unparseable input — returns a ParsedFile with `skipped` or `hasErrors` set (fail open, PLAN §2).
 */
export async function parseSource(
  path: string,
  content: string,
  opts: ParseOptions = {},
): Promise<ParsedFile> {
  const spec = languageForPath(path);
  const lang = spec?.id ?? null;
  if (content.length > MAX_FILE_BYTES) return { ...empty(path, lang, "too-large"), specials: [] };
  if (looksBinary(content)) return empty(path, lang, "binary");
  const specials = extractFileSpecials(path, content);
  if (!spec) return { ...empty(path, null, "unsupported"), specials };
  if (!(await languageAvailable(spec.id))) return { ...empty(path, lang, "unsupported"), specials };

  const adapter = adapterFor(spec.id);
  const ctx = { lang: spec.id, path, source: content };
  let tree: Tree | null = null;
  try {
    tree = await parseText(spec.id, content);
    const drafts = adapter.extractSymbols(tree, ctx);
    const symbols = finalizeSymbols(spec.id, path, drafts, opts.keepSignatureText ?? true);
    const rawRefs = await adapter.extractReferences(tree, ctx);
    const references: RawReference[] = rawRefs.map((r) => ({
      ...r,
      enclosingSymbolId: enclosingSymbol(symbols, r.line)?.id ?? null,
    }));
    const imports = adapter.extractImports(tree, ctx);
    const codeSpecials = adapter.extractSpecials ? await adapter.extractSpecials(tree, ctx) : [];
    return {
      path,
      lang: spec.id,
      symbols,
      references,
      imports,
      specials: [...specials, ...codeSpecials],
      hasErrors: tree.rootNode.hasError,
    };
  } finally {
    tree?.delete();
  }
}

/** Content hash used by the parse cache: hex16 of the full text. */
export function contentHash(content: string): string {
  return hashText(content);
}

export interface ParseCache {
  get(path: string, hash: string): ParsedFile | undefined | Promise<ParsedFile | undefined>;
  set(path: string, hash: string, parsed: ParsedFile): void | Promise<void>;
}

export class MemoryParseCache implements ParseCache {
  private readonly map = new Map<string, ParsedFile>();
  get(path: string, hash: string): ParsedFile | undefined {
    return this.map.get(`${path}\0${hash}`);
  }
  set(path: string, hash: string, parsed: ParsedFile): void {
    this.map.set(`${path}\0${hash}`, parsed);
  }
  get size(): number {
    return this.map.size;
  }
}

/** Cached parse: re-parses only when (path, contentHash) is unseen. */
export async function parseCached(
  path: string,
  content: string,
  cache: ParseCache,
  opts?: ParseOptions,
): Promise<ParsedFile> {
  const h = contentHash(content);
  const hit = await cache.get(path, h);
  if (hit) return hit;
  const parsed = await parseSource(path, content, opts);
  await cache.set(path, h, parsed);
  return parsed;
}
