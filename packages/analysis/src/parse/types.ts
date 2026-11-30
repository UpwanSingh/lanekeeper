import type { Arity, SymbolDef } from "@lanekeeper/protocol";

export type { Arity };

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
  /** Keyword argument names passed by a call (Python `f(a=1)`). */
  keywords?: string[];
  /** Written as a member access (`x.name(...)`) on a receiver that isn't a known import or class. */
  member?: boolean;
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

export interface ParsedSymbol extends SymbolDef {
  arity?: Arity;
  /**
   * Classes, interfaces and object-shaped types: a hash of what must stay the same (type parameters, heritage, the
   * constructor) and one hash per member, `?`-suffixed when the member is optional, so a change that only adds
   * members can be told from one that alters them (R6).
   */
  shape?: { fixed: string; members: string[] };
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
  | {
      kind: "dependency";
      file: string;
      ecosystem: "npm" | "pypi" | "go" | "cargo";
      name: string;
      version: string;
    }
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
  /** Qualified name of the default export (`export default`, `module.exports = x`), if any. */
  defaultExport?: string;
  /**
   * The source has syntax errors, so declarations may be missing (swallowed by error nodes). Consumers must
   * not report symbols absent from a partial parse as removed.
   */
  partial?: boolean;
  /** Not analyzed at all (too large, binary, or extraction failed): consumers ignore this file entirely. */
  skipped?: "size" | "binary" | "error";
}

export function emptyParsed(path: string, lang: ParsedFile["lang"], tier: ParsedFile["tier"]): ParsedFile {
  return { path, lang, tier, symbols: [], refs: [], imports: [], envReads: [], routes: [], facts: [] };
}
