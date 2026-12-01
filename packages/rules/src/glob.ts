import { type ClaimTarget, parseSymbolId } from "@lanekeeper/protocol";

// Globs are matched by simulating a small automaton (Thompson's construction) instead of a backtracking RegExp:
// the work is linear in the path for any glob (at most path length x glob size), so a glob from a claim, a policy
// file or CODEOWNERS can't stall the room, a hook or the API (`**/**/**/…` and `*a*a*a…z` were exponential).

export interface GlobMatcher {
  test(path: string): boolean;
}

/** Compiled globs kept for reuse, least recently used dropped first. */
export const GLOB_CACHE_SIZE = 1000;
const cache = new Map<string, GlobMatcher>();

/** Compiled globs currently cached (for tests and memory checks). */
export function globCacheSize(): number {
  return cache.size;
}

// A glob's pieces, as RegExp: one `[^/]`, star `[^/]*`, any `.*`, dirs `(?:.*/)?`, tail `(?:/.*)?`.
type Piece =
  | { k: "char"; c: number }
  | { k: "one" | "star" | "any" | "dirs" | "tail" }
  | { k: "group"; alts: Piece[][] };

/**
 * A glob's meaning: `**` spans directories (`a/**` also matches `a` itself, `**` inside a segment crosses slashes),
 * `*` and `?` stay within one path segment, `{a,b}` is alternation (an unclosed group closes at the end).
 * Everything else is literal.
 */
function parse(glob: string): Piece[] {
  const top: Piece[] = [];
  const groups: { alts: Piece[][]; parent: Piece[] }[] = [];
  let seq = top;
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*" && glob[i + 1] === "*") {
      const slashBefore = i === 0 || glob[i - 1] === "/";
      const slashAfter = glob[i + 2] === "/";
      if (slashBefore && slashAfter) {
        seq.push({ k: "dirs" });
        i += 2;
      } else if (slashBefore && i + 2 === glob.length && i > 0) {
        // `a/**`: the slash becomes optional along with what follows it. The piece before is that slash, or `dirs`
        // for `**/**` (which then needs one more segment: anything, a slash, then the optional tail).
        const last = seq.pop();
        if (last?.k === "dirs") seq.push({ k: "any" }, { k: "char", c: 47 });
        seq.push({ k: "tail" });
        i += 1;
      } else {
        seq.push({ k: "any" });
        i += 1;
      }
    } else if (ch === "*") seq.push({ k: "star" });
    else if (ch === "?") seq.push({ k: "one" });
    else if (ch === "{" && glob.indexOf("}", i) > i) {
      const group = { alts: [[]] as Piece[][], parent: seq };
      groups.push(group);
      seq = group.alts[0]!;
    } else if (ch === "}" && groups.length > 0) {
      const group = groups.pop()!;
      group.parent.push({ k: "group", alts: group.alts });
      seq = group.parent;
    } else if (ch === "," && groups.length > 0) {
      const alt: Piece[] = [];
      groups.at(-1)!.alts.push(alt);
      seq = alt;
    } else seq.push({ k: "char", c: glob.charCodeAt(i) });
  }
  while (groups.length > 0) {
    const group = groups.pop()!;
    group.parent.push({ k: "group", alts: group.alts });
  }
  return top;
}

const EQ = 0;
const NOT_SLASH = 1;
/** RegExp `.`: anything but a line terminator. */
const DOT = 2;
const SPLIT = 3;
const MATCH = 4;

class Automaton implements GlobMatcher {
  private readonly kind: number[] = [];
  private readonly arg: number[] = [];
  private readonly out1: number[] = [];
  private readonly out2: number[] = [];
  private readonly start: number;
  /** Per-node generation marks, the current and next state lists, and the closure stack (reused across calls). */
  private readonly mark: Uint32Array;
  private readonly lists: Int32Array[];
  private readonly stack: Int32Array;
  private generation = 0;
  /** Literal text every match starts and ends with: most paths are turned away without running the automaton. */
  private readonly prefix: string;
  private readonly suffix: string;

  constructor(glob: string) {
    this.start = this.seq(parse(glob), this.node(MATCH, 0, -1, -1));
    const n = this.kind.length;
    this.mark = new Uint32Array(n);
    this.lists = [new Int32Array(n), new Int32Array(n)];
    this.stack = new Int32Array(2 * n + 1);
    const first = glob.search(/[*?{},]/);
    const last = Math.max(...[..."*?{},"].map((c) => glob.lastIndexOf(c)));
    // `a/**` also matches `a`, so a trailing slash of the prefix is optional.
    this.prefix = glob.slice(0, first).replace(/\/$/, "");
    // `**/a` also matches `a`, so a leading slash of the suffix is optional.
    this.suffix = glob.slice(last + 1).replace(/^\//, "");
  }

  private node(kind: number, arg: number, out1: number, out2: number): number {
    this.kind.push(kind);
    this.arg.push(arg);
    this.out1.push(out1);
    this.out2.push(out2);
    return this.kind.length - 1;
  }

  /** `test` repeated, then `next`. */
  private loop(test: number, next: number): number {
    const split = this.node(SPLIT, 0, -1, next);
    this.out1[split] = this.node(test, 0, split, -1);
    return split;
  }

  /** Builds back to front: each piece's entry node, leading on to `next`. */
  private seq(pieces: Piece[], next: number): number {
    let at = next;
    for (let i = pieces.length - 1; i >= 0; i--) at = this.piece(pieces[i]!, at);
    return at;
  }

  private piece(p: Piece, next: number): number {
    switch (p.k) {
      case "char":
        return this.node(EQ, p.c, next, -1);
      case "one":
        return this.node(NOT_SLASH, 0, next, -1);
      case "star":
        return this.loop(NOT_SLASH, next);
      case "any":
        return this.loop(DOT, next);
      case "dirs":
        return this.node(SPLIT, 0, this.loop(DOT, this.node(EQ, 47, next, -1)), next);
      case "tail":
        return this.node(SPLIT, 0, this.node(EQ, 47, this.loop(DOT, next), -1), next);
      case "group":
        return p.alts
          .map((alt) => this.seq(alt, next))
          .reduceRight((rest, entry) => this.node(SPLIT, 0, entry, rest));
    }
  }

  /**
   * Adds `n` and every node reachable from it without reading a character to `list` (from `size`); returns the
   * new size. Each node is listed once per step (marked with the step's generation).
   */
  private add(list: Int32Array, size: number, n: number): number {
    const stack = this.stack;
    let top = 0;
    let end = size;
    stack[top++] = n;
    while (top > 0) {
      const x = stack[--top]!;
      if (this.mark[x] === this.generation) continue;
      this.mark[x] = this.generation;
      if (this.kind[x] === SPLIT) {
        stack[top++] = this.out2[x]!;
        stack[top++] = this.out1[x]!;
      } else list[end++] = x;
    }
    return end;
  }

  test(path: string): boolean {
    if (!path.startsWith(this.prefix) || !path.endsWith(this.suffix)) return false;
    let current = this.lists[0]!;
    let next = this.lists[1]!;
    this.generation++;
    let size = this.add(current, 0, this.start);
    for (let i = 0; i < path.length && size > 0; i++) {
      const c = path.charCodeAt(i);
      this.generation++;
      let nextSize = 0;
      for (let j = 0; j < size; j++) {
        const x = current[j]!;
        const k = this.kind[x];
        const ok =
          k === EQ
            ? this.arg[x] === c
            : k === NOT_SLASH
              ? c !== 47
              : k === DOT && c !== 10 && c !== 13 && c !== 0x2028 && c !== 0x2029;
        if (ok) nextSize = this.add(next, nextSize, this.out1[x]!);
      }
      [current, next] = [next, current];
      size = nextSize;
    }
    for (let j = 0; j < size; j++) if (this.kind[current[j]!] === MATCH) return true;
    return false;
  }
}

/** Compiles (or reuses) a glob's matcher. */
export function compileGlob(glob: string): GlobMatcher {
  const cached = cache.get(glob);
  if (cached) {
    cache.delete(glob);
    cache.set(glob, cached);
    return cached;
  }
  const compiled: GlobMatcher = /[*?{]/.test(glob) ? new Automaton(glob) : { test: (p) => p === glob };
  cache.set(glob, compiled);
  if (cache.size > GLOB_CACHE_SIZE) cache.delete(cache.keys().next().value!);
  return compiled;
}

/** @deprecated The name of the old RegExp compiler; same as compileGlob. */
export const globToRegExp = compileGlob;

export function matchesGlob(path: string, glob: string): boolean {
  return compileGlob(glob).test(path);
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
