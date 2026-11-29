import { symbolIdOf } from "@lanekeeper/protocol";
import { Parser } from "web-tree-sitter";
import { extractPython } from "./lang/python.ts";
import { LANGS, langForPath, loadLanguage } from "./lang/registry.ts";
import { extractTypeScript } from "./lang/typescript.ts";
import { extractSpecial, isSpecialPath } from "./special.ts";
import { emptyParsed, type LangId, type ParsedFile } from "./types.ts";
import { reportParseError } from "./util.ts";

export { LANGS, langForPath, loadLanguage } from "./lang/registry.ts";
export * from "./special.ts";
export * from "./types.ts";
export { setParseErrorHandler } from "./util.ts";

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

const parsers = new Map<LangId, Promise<Parser | null>>();

function parserFor(lang: LangId): Promise<Parser | null> {
  let p = parsers.get(lang);
  if (!p) {
    // Cache the promise, not the parser, so concurrent first calls share one Parser instead of leaking extras.
    p = loadLanguage(lang).then((language) => {
      if (!language) return null;
      const parser = new Parser();
      parser.setLanguage(language);
      return parser;
    });
    p.catch(() => parsers.delete(lang));
    parsers.set(lang, p);
  }
  return p;
}

/**
 * Extracts symbols, references, imports, env reads and routes from one file. Never throws: files that are
 * too large, binary, or fail to parse come back with `skipped` set so callers can ignore them, and source
 * with syntax errors comes back `partial`.
 */
export async function parseFile(path: string, content: string): Promise<ParsedFile> {
  if (isSkippedPath(path)) return emptyParsed(path, "special", 0);
  const special = isSpecialPath(path);
  const tooBig = content.length > MAX_FILE_BYTES;
  if (tooBig || looksBinary(content)) {
    const out = emptyParsed(path, "special", 0);
    out.skipped = tooBig ? "size" : "binary";
    // Lockfiles can be large or binary (bun.lockb); their fact doesn't depend on the content.
    if (special) out.facts.push(...extractSpecial(path, "").facts.filter((f) => f.kind === "lockfile"));
    return out;
  }
  const lang = langForPath(path);
  try {
    const out = lang ? await parseSource(path, lang, content) : emptyParsed(path, "special", 0);
    if (special) {
      const extracted = extractSpecial(path, content);
      out.facts.push(...extracted.facts);
      out.routes.push(...extracted.routes);
    }
    return out;
  } catch (err) {
    reportParseError(path, err);
    const out = emptyParsed(path, lang ?? "special", lang ? LANGS[lang].tier : 0);
    out.skipped = "error";
    return out;
  }
}

async function parseSource(path: string, lang: LangId, content: string): Promise<ParsedFile> {
  const spec = LANGS[lang];
  const out = emptyParsed(path, lang, spec.tier);
  const parser = await parserFor(lang);
  if (!parser) return out;
  const tree = parser.parse(content);
  if (!tree) return out;
  try {
    if (tree.rootNode.hasError) out.partial = true;
    if (lang === "ts" || lang === "tsx" || lang === "js") extractTypeScript(tree.rootNode, out);
    else if (lang === "py") extractPython(tree.rootNode, out);
    else {
      // Tier-2 extraction is loaded on first use so Tier-1-only repos never pay for it.
      const { extractTags } = await import("./lang/tags.ts");
      await extractTags(tree.rootNode, out, lang);
    }
  } finally {
    tree.delete();
  }
  return out;
}

/** `file#name` and `lang:file#name` are symbol claims; anything else is a path glob. */
export function parseClaimTarget(
  raw: string,
): { type: "symbol"; symbolId: string } | { type: "path"; glob: string } {
  if (/^[a-z]+:.+#.+/.test(raw)) return { type: "symbol", symbolId: raw };
  const hash = raw.indexOf("#");
  if (hash > 0) {
    const file = raw.slice(0, hash);
    return { type: "symbol", symbolId: symbolIdOf(langForPath(file) ?? "txt", file, raw.slice(hash + 1)) };
  }
  return { type: "path", glob: raw };
}
