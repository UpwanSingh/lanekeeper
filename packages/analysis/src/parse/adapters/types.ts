import type { LanguageId } from "@lanekeeper/protocol";
import type { Node, Tree } from "web-tree-sitter";
import type { ImportDecl, RawReference, SpecialItem, SymbolDraft } from "../types.js";

export interface ExtractContext {
  lang: LanguageId;
  path: string;
  source: string;
}

/** Per-language extraction. Adapters return drafts; the driver assigns ids, hashes and enclosing symbols. */
export interface LanguageAdapter {
  lang: LanguageId;
  extractSymbols(tree: Tree, ctx: ExtractContext): SymbolDraft[];
  extractReferences(tree: Tree, ctx: ExtractContext): Promise<Omit<RawReference, "enclosingSymbolId">[]>;
  extractImports(tree: Tree, ctx: ExtractContext): ImportDecl[];
  /** Language-aware specials (routes from framework calls, env usages). Optional. */
  extractSpecials?(tree: Tree, ctx: ExtractContext): Promise<SpecialItem[]>;
}

export function line(node: Node): number {
  return node.startPosition.row + 1;
}

export function field(node: Node, name: string): Node | null {
  return node.childForFieldName(name);
}

/** Unquote a string literal node (`"x"`, `'x'`, `` `x` ``), returning its raw inner text. */
export function stringValue(node: Node | null): string | null {
  if (!node) return null;
  const t = node.text;
  if (
    t.length >= 2 &&
    ((t.startsWith('"') && t.endsWith('"')) ||
      (t.startsWith("'") && t.endsWith("'")) ||
      (t.startsWith("`") && t.endsWith("`")))
  ) {
    return t.slice(1, -1);
  }
  // python triple quotes / prefixed strings
  const m = /^[a-zA-Z]*("""|'''|"|')([\s\S]*)\1$/.exec(t);
  return m ? (m[2] ?? "") : null;
}
