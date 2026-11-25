import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { LanguageId } from "@lanekeeper/protocol";
import { Language, Parser, Query } from "web-tree-sitter";
import { languageById } from "./languages.js";

const require = createRequire(import.meta.url);

let initPromise: Promise<void> | null = null;
const languages = new Map<LanguageId, Promise<Language>>();
const queries = new Map<string, Query>();

/** Directory containing the grammar wasm files; overridable for extra grammars (e.g. self-built Kotlin). */
let extraGrammarDirs: string[] = [];
export function addGrammarDir(dir: string): void {
  extraGrammarDirs = [...extraGrammarDirs, dir];
  languages.clear();
}

function bundledGrammarDir(): string {
  return join(dirname(require.resolve("@vscode/tree-sitter-wasm/package.json")), "wasm");
}

async function ensureInit(): Promise<void> {
  if (!initPromise) initPromise = Parser.init();
  return initPromise;
}

async function readFirst(paths: string[]): Promise<Uint8Array> {
  let lastErr: unknown;
  for (const p of paths) {
    try {
      return new Uint8Array(await readFile(p));
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`no grammar found in ${paths.join(", ")}`);
}

/** Load (once) the tree-sitter Language for `id`. Throws if its grammar wasm is not available. */
export function loadLanguage(id: LanguageId): Promise<Language> {
  let p = languages.get(id);
  if (!p) {
    p = (async () => {
      await ensureInit();
      const spec = languageById(id);
      const candidates = [...extraGrammarDirs, bundledGrammarDir()].map((d) => join(d, spec.wasm));
      const bytes = await readFirst(candidates);
      return Language.load(bytes);
    })();
    languages.set(id, p);
    p.catch(() => languages.delete(id));
  }
  return p;
}

/** True when the grammar for `id` can be loaded in this installation. */
export async function languageAvailable(id: LanguageId): Promise<boolean> {
  try {
    await loadLanguage(id);
    return true;
  } catch {
    return false;
  }
}

/** Compile (once) a query for a language. Keyed by language id + query name. */
export async function getQuery(id: LanguageId, name: string, source: string): Promise<Query> {
  const key = `${id}:${name}`;
  const cached = queries.get(key);
  if (cached) return cached;
  const lang = await loadLanguage(id);
  const q = new Query(lang, source);
  queries.set(key, q);
  return q;
}

let sharedParser: Parser | null = null;

/** Parse `text` with the given language. The caller must `tree.delete()` when done. */
export async function parseText(id: LanguageId, text: string) {
  const lang = await loadLanguage(id);
  if (!sharedParser) sharedParser = new Parser();
  sharedParser.setLanguage(lang);
  const tree = sharedParser.parse(text);
  if (!tree) throw new Error(`tree-sitter returned no tree for ${id}`);
  return tree;
}
