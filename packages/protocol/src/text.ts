import { z } from "zod";

/**
 * Text that other machines show to their agents and people: one line, no control characters, bounded. A lane label
 * from a teammate's machine must not be able to smuggle instructions into an agent's context.
 */
export const plainText = (max: number) =>
  z.string().max(max).refine(isPlainLine, "a single line without control characters");

/** No control characters (newlines, tabs, escape sequences). */
export function isPlainLine(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}
