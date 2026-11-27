// CODEOWNERS (PLAN.md §23 `owners: { from: CODEOWNERS }`): who owns a path, so clash suggestions can name them.
// GitHub's rules: patterns follow gitignore, the last matching line wins, and a line with no owners means nobody.
import { globToRegExp } from "./glob.ts";

export interface OwnerRule {
  pattern: string;
  owners: string[];
  /** Globs the pattern stands for (the path itself, or anything under it). */
  globs: string[];
}

/** A CODEOWNERS pattern as globs: anchored at the root when it starts with or contains a slash, else anywhere. */
function globsOf(pattern: string): string[] {
  let p = pattern;
  const dirOnly = p.endsWith("/");
  if (dirOnly) p = p.slice(0, -1);
  const anchored = p.startsWith("/") || p.includes("/");
  if (p.startsWith("/")) p = p.slice(1);
  const base = anchored ? p : `**/${p}`;
  if (dirOnly) return [`${base}/**`];
  // A plain name may be a directory, which covers everything beneath it; `docs/*` covers direct children only.
  return p.split("/").at(-1)?.includes("*") ? [base] : [base, `${base}/**`];
}

export function parseCodeowners(text: string): OwnerRule[] {
  const rules: OwnerRule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    // A trimmed, non-empty line always has a first field.
    const [pattern, ...rest] = line.split(/\s+/) as [string, ...string[]];
    const owners = rest.filter((o) => !o.startsWith("#") && o.includes("@"));
    rules.push({ pattern, owners, globs: globsOf(pattern) });
  }
  return rules;
}

/** The owners of a repository-relative path: the last matching rule's (possibly none). */
export function ownersFor(rules: OwnerRule[], path: string): string[] {
  for (let i = rules.length - 1; i >= 0; i--) {
    const r = rules[i]!;
    if (r.globs.some((g) => globToRegExp(g).test(path))) return r.owners;
  }
  return [];
}
