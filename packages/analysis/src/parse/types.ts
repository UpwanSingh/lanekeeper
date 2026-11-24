import type { SymbolDef } from "@lanekeeper/protocol";

export type LangId = "ts" | "tsx" | "js" | "py" | "go" | "rs" | "java" | "kt" | "swift" | "rb" | "cs" | "php";

export type RefKind = "call" | "new" | "type" | "jsx" | "decorator" | "identifier";

/** A use of a name inside a file, before resolution against imports and the repo symbol index. */
export interface RawRef {
  /** Identifier as written, e.g. "login" for `auth.login(u)`. */
  name: string;
  /** Receiver/namespace when written as `qualifier.name` (only for simple identifiers). */
  qualifier?: string;
  kind: RefKind;
  line: number;
  /** Qualified name of the enclosing symbol, null at module level. */
  enclosing: string | null;
  /** Number of arguments for calls and `new` expressions. */
  argCount?: number;
}

export interface ImportBinding {
  /** Exported name in the source module: a name, "default", or "*" for namespace imports. */
  imported: string;
  /** Local binding name in this file. */
  local: string;
}

export interface ImportDecl {
  /** Module specifier as written ("./auth", "react", ".models" for Python relative imports). */
  source: string;
  names: ImportBinding[];
  line: number;
  /** True for `export … from` re-exports. */
  reexport?: boolean;
}

export interface RouteDecl {
  method: string;
  path: string;
  line: number;
}

/** Arity of a callable, used to tell compatible signature changes from breaking ones. */
export interface Arity {
  min: number;
  /** null when variadic (rest/`*args`). */
  max: number | null;
}

export interface ParsedSymbol extends SymbolDef {
  arity?: Arity;
}

/**
 * What a special (non-source) file declares at one point in time. The change model diffs facts between
 * the base and the lane to produce SpecialChange records.
 */
export type SpecialFact =
  | {
      kind: "migration";
      file: string;
      /** Migration directory, so sequences only compare within one migrations folder. */
      dir: string;
      seq: string;
      seqType: "number" | "timestamp";
      tables: string[];
    }
  | { kind: "dependency"; file: string; ecosystem: "npm" | "pypi" | "go" | "cargo"; name: string; version: string }
  | { kind: "lockfile"; file: string }
  | { kind: "env"; file: string; name: string; valueHash?: string };

export interface ParsedFile {
  path: string;
  lang: LangId | "special";
  tier: 1 | 2 | 0;
  symbols: ParsedSymbol[];
  refs: RawRef[];
  imports: ImportDecl[];
  envReads: { name: string; line: number }[];
  routes: RouteDecl[];
  facts: SpecialFact[];
}

export function emptyParsed(path: string, lang: ParsedFile["lang"], tier: ParsedFile["tier"]): ParsedFile {
  return { path, lang, tier, symbols: [], refs: [], imports: [], envReads: [], routes: [], facts: [] };
}
