import type { LanguageId } from "@lanekeeper/protocol";

export type Tier = 1 | 2;

export interface LanguageSpec {
  id: LanguageId;
  tier: Tier;
  /** File extensions (lowercase, with dot). */
  extensions: readonly string[];
  /** Grammar wasm basename inside the grammar bundle. */
  wasm: string;
  /** Exact basenames that map to this language (e.g. "Rakefile"). */
  filenames?: readonly string[];
}

export const LANGUAGES: readonly LanguageSpec[] = [
  { id: "ts", tier: 1, extensions: [".ts", ".mts", ".cts"], wasm: "tree-sitter-typescript.wasm" },
  { id: "tsx", tier: 1, extensions: [".tsx"], wasm: "tree-sitter-tsx.wasm" },
  { id: "js", tier: 1, extensions: [".js", ".mjs", ".cjs", ".jsx"], wasm: "tree-sitter-javascript.wasm" },
  { id: "py", tier: 1, extensions: [".py", ".pyi"], wasm: "tree-sitter-python.wasm" },
  { id: "go", tier: 2, extensions: [".go"], wasm: "tree-sitter-go.wasm" },
  { id: "rs", tier: 2, extensions: [".rs"], wasm: "tree-sitter-rust.wasm" },
  { id: "java", tier: 2, extensions: [".java"], wasm: "tree-sitter-java.wasm" },
  { id: "kt", tier: 2, extensions: [".kt", ".kts"], wasm: "tree-sitter-kotlin.wasm" },
  { id: "swift", tier: 2, extensions: [".swift"], wasm: "tree-sitter-swift.wasm" },
  {
    id: "rb",
    tier: 2,
    extensions: [".rb", ".rake"],
    wasm: "tree-sitter-ruby.wasm",
    filenames: ["Rakefile", "Gemfile"],
  },
  { id: "cs", tier: 2, extensions: [".cs"], wasm: "tree-sitter-c-sharp.wasm" },
  { id: "php", tier: 2, extensions: [".php"], wasm: "tree-sitter-php.wasm" },
];

const byExt = new Map<string, LanguageSpec>();
const byName = new Map<string, LanguageSpec>();
for (const l of LANGUAGES) {
  for (const e of l.extensions) byExt.set(e, l);
  for (const n of l.filenames ?? []) byName.set(n, l);
}

/** Language for a repo-relative path, or null when Lanekeeper does not parse it. */
export function languageForPath(relPath: string): LanguageSpec | null {
  const base = relPath.slice(relPath.lastIndexOf("/") + 1);
  const named = byName.get(base);
  if (named) return named;
  const dot = base.lastIndexOf(".");
  if (dot === -1) return null;
  // `.d.ts` is TypeScript; handle double extensions generically by trying the last extension.
  return byExt.get(base.slice(dot).toLowerCase()) ?? null;
}

export function languageById(id: LanguageId): LanguageSpec {
  const l = LANGUAGES.find((x) => x.id === id);
  if (!l) throw new Error(`unknown language ${id}`);
  return l;
}
