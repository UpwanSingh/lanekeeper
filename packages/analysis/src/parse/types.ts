import type { LanguageId, SymbolDef, SymbolKind } from "@lanekeeper/protocol";

export type RefKind = "call" | "type" | "new" | "jsx" | "decorator" | "extends";

/** A reference found in a file (unresolved; resolution happens in the change model with the repo index). */
export interface RawReference {
  /** Identifier as written (member name for `obj.member()`). */
  name: string;
  /** Receiver for member calls (`ns` in `ns.go()`, `this`, `self`), undefined for bare identifiers. */
  qualifier?: string;
  kind: RefKind;
  /** 1-based line. */
  line: number;
  startIndex: number;
  /** Symbol whose body contains the reference, or null at module level. */
  enclosingSymbolId: string | null;
}

export interface ImportDecl {
  /** Local binding name; for `import * as ns` the namespace name; for side-effect/re-exports "*". */
  localName: string;
  /** Name in the source module: "default", "*" (namespace), or the exported name. */
  importedName: string;
  /** Module specifier as written (`./mod`, `pkg`, `.utils`). */
  module: string;
  /** Relative Python import depth (number of leading dots), 0 otherwise. */
  relativeLevel: number;
  line: number;
  /** True for `export * from` / `export { x } from` (TS) — re-export, not a local binding. */
  reexport?: true;
}

export type SpecialItemKind = "migration" | "dependency" | "env" | "route" | "lockfile";

/** A language-agnostic item extracted by file pattern (PLAN §8 special extractors). */
export interface SpecialItem {
  kind: SpecialItemKind;
  /** Stable key: migration sequence, `dep:npm:react`, `env:FOO`, `route:GET /users/:id`, lockfile path. */
  key: string;
  /** Normalized value when meaningful (dependency version, env default, migration tables as JSON). */
  value?: string;
  line: number;
  meta?: Record<string, string | number | string[]>;
}

export interface ParsedFile {
  path: string;
  lang: LanguageId | null;
  symbols: SymbolDef[];
  references: RawReference[];
  imports: ImportDecl[];
  specials: SpecialItem[];
  /** The grammar reported syntax errors (results may be partial). */
  hasErrors: boolean;
  /** Why the file was skipped (binary, too large, ignored), if it was. */
  skipped?: "binary" | "too-large" | "unsupported";
}

export interface SymbolDraft {
  kind: SymbolKind;
  name: string;
  qualifiedName: string;
  startLine: number;
  endLine: number;
  exported: boolean;
  signatureText: string;
  bodyText: string;
}
