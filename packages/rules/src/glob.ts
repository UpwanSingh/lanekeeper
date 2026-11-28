import { type ClaimTarget, parseSymbolId } from "@lanekeeper/protocol";

const cache = new Map<string, RegExp>();

/**
 * Converts a path glob to a RegExp: `**` spans directories (`a/**` also matches `a` itself), `*` and `?`
 * stay within one path segment, `{a,b}` is alternation. Everything else is literal.
 */
export function globToRegExp(glob: string): RegExp {
  const cached = cache.get(glob);
  if (cached) return cached;
  let re = "";
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*" && glob[i + 1] === "*") {
      const slashBefore = i === 0 || glob[i - 1] === "/";
      const slashAfter = glob[i + 2] === "/";
      if (slashBefore && slashAfter) {
        re += "(?:.*/)?";
        i += 2;
      } else if (slashBefore && i + 2 === glob.length && i > 0) {
        re = `${re.slice(0, -1)}(?:/.*)?`;
        i += 1;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (ch === "*") re += "[^/]*";
    else if (ch === "?") re += "[^/]";
    else if (ch === "{" && glob.indexOf("}", i) > i) {
      re += "(?:";
      depth++;
    } else if (ch === "}" && depth > 0) {
      re += ")";
      depth--;
    } else if (ch === "," && depth > 0) re += "|";
    else re += /[.+^$()|[\]\\{}]/.test(ch) ? `\\${ch}` : ch;
  }
  const compiled = new RegExp(`^${re}$`);
  cache.set(glob, compiled);
  return compiled;
}

export function matchesGlob(path: string, glob: string): boolean {
  return globToRegExp(glob).test(path);
}

/** Literal directory prefix of a glob: everything before its first wildcard, without a trailing slash. */
function stem(glob: string): string {
  return glob.split(/[*?{[]/)[0]!.replace(/\/$/, "");
}

/** The literal directories a wildcard glob starts with: its stem cut back to the last whole path segment. */
function dirStem(glob: string): string {
  const literal = glob.split(/[*?{[]/)[0]!;
  return literal.slice(0, literal.lastIndexOf("/") + 1).replace(/\/$/, "");
}

/**
 * Whether a recursive glob (`**`) can reach into the directory another wildcard glob starts in. A literal path
 * is already decided exactly by matching it against the glob.
 */
function reaches(outer: string, inner: string): boolean {
  if (!outer.includes("**") || !/[*?{[]/.test(inner)) return false;
  const o = dirStem(outer);
  const i = dirStem(inner);
  return o === "" || i === o || i.startsWith(`${o}/`);
}

/**
 * Whether two claim targets can cover the same code: equal symbols; globs where either matches the other's
 * literal prefix, or a recursive glob reaches the other's directory (over-approximated: refusing an exclusive
 * claim by mistake is better than granting two); a symbol whose file a glob matches.
 */
export function claimTargetsOverlap(a: ClaimTarget, b: ClaimTarget): boolean {
  if (a.type === "symbol" && b.type === "symbol") return a.symbolId === b.symbolId;
  if (a.type === "path" && b.type === "path") {
    return (
      a.glob === b.glob ||
      matchesGlob(stem(b.glob), a.glob) ||
      matchesGlob(stem(a.glob), b.glob) ||
      stem(a.glob) === stem(b.glob) ||
      reaches(a.glob, b.glob) ||
      reaches(b.glob, a.glob)
    );
  }
  const symbol = a.type === "symbol" ? a.symbolId : (b as { symbolId: string }).symbolId;
  const glob = a.type === "path" ? a.glob : (b as { glob: string }).glob;
  const file = parseSymbolId(symbol)?.file;
  return file !== undefined && matchesGlob(file, glob);
}
