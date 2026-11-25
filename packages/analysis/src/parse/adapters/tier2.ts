import type { LanguageId } from "@lanekeeper/protocol";
import type { Tree } from "web-tree-sitter";
import type { ImportDecl, RawReference, SymbolDraft } from "../types.js";
import type { ExtractContext, LanguageAdapter } from "./types.js";

/** Placeholder; replaced by the tags-based implementation below in this milestone. */
export class TierTwoAdapter implements LanguageAdapter {
  constructor(public readonly lang: LanguageId) {}
  extractSymbols(_tree: Tree, _ctx: ExtractContext): SymbolDraft[] {
    return [];
  }
  async extractReferences(
    _tree: Tree,
    _ctx: ExtractContext,
  ): Promise<Omit<RawReference, "enclosingSymbolId">[]> {
    return [];
  }
  extractImports(_tree: Tree, _ctx: ExtractContext): ImportDecl[] {
    return [];
  }
}
