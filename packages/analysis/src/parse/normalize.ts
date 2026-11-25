import { hex16 } from "@lanekeeper/protocol";
import type { Node } from "web-tree-sitter";

/** Collapse whitespace and trim; the standard normalization for signature text. */
export function collapseWs(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/\s*([(){}[\]<>,:;=|&?.])\s*/g, "$1")
    .trim();
}

/** Text of `node` with the given child ranges removed (used to drop comments or a body). */
export function textExcluding(node: Node, excluded: readonly Node[]): string {
  const base = node.startIndex;
  const src = node.text;
  const ranges = excluded
    .filter((e) => e.startIndex >= node.startIndex && e.endIndex <= node.endIndex)
    .map((e) => [e.startIndex - base, e.endIndex - base] as const)
    .sort((a, b) => a[0] - b[0]);
  let out = "";
  let cursor = 0;
  for (const [s, e] of ranges) {
    if (s < cursor) continue;
    out += src.slice(cursor, s);
    cursor = e;
  }
  out += src.slice(cursor);
  return out;
}

/** Comment nodes inside `node` (grammar-neutral: all grammars we ship name them `comment` or `*_comment`). */
export function commentsWithin(node: Node): Node[] {
  return node.descendantsOfType(["comment", "line_comment", "block_comment", "doc_comment"]);
}

/** Body text with comments stripped and whitespace collapsed. */
export function normalizeBody(node: Node | null): string {
  if (!node) return "";
  return collapseWs(textExcluding(node, commentsWithin(node)));
}

export function hashText(text: string): string {
  return hex16(text);
}
