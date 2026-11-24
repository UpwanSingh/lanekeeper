import { hex16 } from "@lanekeeper/protocol";
import type { Node } from "web-tree-sitter";

const COMMENT_TYPES = new Set(["comment", "line_comment", "block_comment", "doc_comment", "multiline_comment"]);

export function isComment(type: string): boolean {
  return COMMENT_TYPES.has(type);
}

/**
 * Leaf tokens of `node` in source order, comments dropped. Whitespace and formatting disappear because
 * only token texts are kept. Subtrees whose node id is in `skip` are left out entirely.
 */
export function leafTokens(node: Node, skip?: ReadonlySet<number>): string[] {
  const out: string[] = [];
  const cursor = node.walk();
  try {
    for (;;) {
      const skipped = isComment(cursor.nodeType) || (skip?.has(cursor.nodeId) ?? false);
      if (!skipped) {
        if (cursor.gotoFirstChild()) continue;
        const text = cursor.nodeText;
        if (text) out.push(text);
      }
      while (!cursor.gotoNextSibling()) {
        if (!cursor.gotoParent()) return out;
      }
    }
  } finally {
    cursor.delete();
  }
}

/** Whitespace- and comment-insensitive text of a node, e.g. for signature display or hashing. */
export function normalizedText(node: Node | null | undefined, skip?: ReadonlySet<number>): string {
  return node ? leafTokens(node, skip).join(" ") : "";
}

export function hashTokens(parts: readonly string[]): string {
  return hex16(parts.join("\u0001"));
}

/** 1-based line of a node's first character. */
export function lineOf(node: Node): number {
  return node.startPosition.row + 1;
}

export function endLineOf(node: Node): number {
  return node.endPosition.row + 1;
}

/** Collapses runs of whitespace for display text (signatures shown to agents). */
export function squash(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Value of a string literal without quotes; null for anything with interpolation or that isn't a string. */
export function stringValue(node: Node | null | undefined): string | null {
  if (!node) return null;
  if (node.type === "template_string") {
    return node.namedChildren.some((c) => c?.type === "template_substitution") ? null : node.text.slice(1, -1);
  }
  if (node.type !== "string" && node.type !== "string_literal" && node.type !== "interpreted_string_literal") {
    return null;
  }
  if (node.namedChildren.some((c) => c?.type === "interpolation")) return null;
  const m = /^[a-zA-Z]{0,2}('''|"""|'|"|`)([\s\S]*)\1$/.exec(node.text);
  return m ? m[2]! : null;
}
