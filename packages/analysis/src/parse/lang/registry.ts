import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { Language, Parser } from "web-tree-sitter";
import type { LangId } from "../types.ts";

export interface LangSpec {
  id: LangId;
  tier: 1 | 2;
  extensions: string[];
  /** npm package and file providing the grammar wasm. */
  grammar: { pkg: string; file: string };
}

export const LANGS: Record<LangId, LangSpec> = {
  ts: {
    id: "ts",
    tier: 1,
    extensions: [".ts", ".mts", ".cts"],
    grammar: { pkg: "tree-sitter-typescript", file: "tree-sitter-typescript.wasm" },
  },
  tsx: {
    id: "tsx",
    tier: 1,
    extensions: [".tsx"],
    grammar: { pkg: "tree-sitter-typescript", file: "tree-sitter-tsx.wasm" },
  },
  js: {
    id: "js",
    tier: 1,
    extensions: [".js", ".jsx", ".mjs", ".cjs"],
    grammar: { pkg: "tree-sitter-javascript", file: "tree-sitter-javascript.wasm" },
  },
  py: {
    id: "py",
    tier: 1,
    extensions: [".py", ".pyi"],
    grammar: { pkg: "tree-sitter-python", file: "tree-sitter-python.wasm" },
  },
  go: {
    id: "go",
    tier: 2,
    extensions: [".go"],
    grammar: { pkg: "tree-sitter-go", file: "tree-sitter-go.wasm" },
  },
  rs: {
    id: "rs",
    tier: 2,
    extensions: [".rs"],
    grammar: { pkg: "tree-sitter-rust", file: "tree-sitter-rust.wasm" },
  },
  java: {
    id: "java",
    tier: 2,
    extensions: [".java"],
    grammar: { pkg: "tree-sitter-java", file: "tree-sitter-java.wasm" },
  },
  kt: {
    id: "kt",
    tier: 2,
    extensions: [".kt", ".kts"],
    grammar: { pkg: "@tree-sitter-grammars/tree-sitter-kotlin", file: "tree-sitter-kotlin.wasm" },
  },
  swift: {
    id: "swift",
    tier: 2,
    extensions: [".swift"],
    grammar: { pkg: "tree-sitter-swift", file: "tree-sitter-swift.wasm" },
  },
  rb: {
    id: "rb",
    tier: 2,
    extensions: [".rb"],
    grammar: { pkg: "tree-sitter-ruby", file: "tree-sitter-ruby.wasm" },
  },
  cs: {
    id: "cs",
    tier: 2,
    extensions: [".cs"],
    grammar: { pkg: "tree-sitter-c-sharp", file: "tree-sitter-c_sharp.wasm" },
  },
  php: {
    id: "php",
    tier: 2,
    extensions: [".php"],
    grammar: { pkg: "tree-sitter-php", file: "tree-sitter-php.wasm" },
  },
};

const BY_EXT = new Map<string, LangId>();
for (const spec of Object.values(LANGS)) for (const ext of spec.extensions) BY_EXT.set(ext, spec.id);

export function langForPath(path: string): LangId | null {
  const dot = path.lastIndexOf(".");
  if (dot < 0 || dot < path.lastIndexOf("/")) return null;
  return BY_EXT.get(path.slice(dot).toLowerCase()) ?? null;
}

const require = createRequire(import.meta.url);

/**
 * Locates a grammar wasm: shipped next to the bundle or vendored in the package first, then the grammar's npm
 * package (development).
 */
export function grammarPath(spec: LangSpec): string | null {
  // dist/grammars next to the bundle, then the package's own grammars/ (grammars npm doesn't ship, e.g. Swift).
  for (const rel of [`./grammars/${spec.grammar.file}`, `../../../grammars/${spec.grammar.file}`]) {
    const path = fileURLToPath(new URL(rel, import.meta.url));
    if (existsSync(path)) return path;
  }
  try {
    return require.resolve(`${spec.grammar.pkg}/${spec.grammar.file}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND") return null;
    throw err;
  }
}

/**
 * Where web-tree-sitter finds its own wasm: `wasm/` next to the bundle (the CLI, the Action, a compiled binary), else
 * its default beside the library (development).
 */
function locateRuntime(name: string, scriptDirectory: string): string {
  const shipped = fileURLToPath(new URL(`./wasm/${name}`, import.meta.url));
  return existsSync(shipped) ? shipped : scriptDirectory + name;
}

let init: Promise<void> | null = null;
const languages = new Map<LangId, Promise<Language | null>>();

/** Loads (once) and returns the tree-sitter language, or null when its grammar is not available. */
export function loadLanguage(id: LangId): Promise<Language | null> {
  let p = languages.get(id);
  if (!p) {
    if (!init) {
      init = Parser.init({ locateFile: locateRuntime });
      init.catch(() => {
        init = null;
      });
    }
    p = init.then(async () => {
      const path = grammarPath(LANGS[id]);
      return path ? Language.load(path) : null;
    });
    // A failed load is not cached, so a transient error doesn't disable the language for the process.
    p.catch(() => languages.delete(id));
    languages.set(id, p);
  }
  return p;
}
