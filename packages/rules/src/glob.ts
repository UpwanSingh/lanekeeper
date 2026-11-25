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
