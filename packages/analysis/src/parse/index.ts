import { Parser } from "web-tree-sitter";
import { extractTags } from "./lang/tags.ts";
import { extractPython } from "./lang/python.ts";
import { LANGS, langForPath, loadLanguage } from "./lang/registry.ts";
import { extractTypeScript } from "./lang/typescript.ts";
import { extractSpecial, isSpecialPath } from "./special.ts";
import { emptyParsed, type LangId, type ParsedFile } from "./types.ts";

export * from "./special.ts";
export * from "./types.ts";
export { LANGS, langForPath, loadLanguage } from "./lang/registry.ts";

export const MAX_FILE_BYTES = 1024 * 1024;

const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  ".next",
  "vendor",
  "__pycache__",
  ".git",
  ".venv",
  "venv",
  "target",
  "coverage",
  ".turbo",
  ".svelte-kit",
  ".nuxt",
  "out",
]);

/** Paths never worth parsing: generated and vendored directories, minified bundles. */
export function isSkippedPath(path: string): boolean {
  const parts = path.split("/");
  for (let i = 0; i < parts.length - 1; i++) if (SKIP_DIRS.has(parts[i]!)) return true;
  return /\.min\.(js|css)$|\.map$/.test(path);
}

export function looksBinary(content: string): boolean {
  const n = Math.min(content.length, 8000);
  for (let i = 0; i < n; i++) if (content.charCodeAt(i) === 0) return true;
  return false;
}

/** True when Lanekeeper extracts anything from this path (source in a known language or a special file). */
export function isAnalyzable(path: string): boolean {
  return !isSkippedPath(path) && (langForPath(path) !== null || isSpecialPath(path));
}

const parsers = new Map<LangId, Parser>();

async function parserFor(lang: LangId): Promise<Parser | null> {
  const existing = parsers.get(lang);
  if (existing) return existing;
  const language = await loadLanguage(lang);
  if (!language) return null;
  const parser = new Parser();
  parser.setLanguage(language);
  parsers.set(lang, parser);
  return parser;
}

/**
 * Extracts symbols, references, imports, env reads and routes from one file. Returns an empty result for
 * files that are skipped, too large, binary, or in a language whose grammar is unavailable.
 */
export async function parseFile(path: string, content: string): Promise<ParsedFile> {
  if (isSkippedPath(path) || content.length > MAX_FILE_BYTES || looksBinary(content)) {
    return emptyParsed(path, "special", 0);
  }
  const lang = langForPath(path);
  const out = lang ? await parseSource(path, lang, content) : emptyParsed(path, "special", 0);
  if (isSpecialPath(path)) {
    const special = extractSpecial(path, content);
    out.facts.push(...special.facts);
    out.routes.push(...special.routes);
  }
  return out;
}

async function parseSource(path: string, lang: LangId, content: string): Promise<ParsedFile> {
  const spec = LANGS[lang];
  const out = emptyParsed(path, lang, spec.tier);
  const parser = await parserFor(lang);
  if (!parser) return out;
  const tree = parser.parse(content);
  if (!tree) return out;
  try {
    if (lang === "ts" || lang === "tsx" || lang === "js") extractTypeScript(tree.rootNode, out);
    else if (lang === "py") extractPython(tree.rootNode, out);
    else await extractTags(tree.rootNode, out, lang);
  } finally {
    tree.delete();
  }
  return out;
}
