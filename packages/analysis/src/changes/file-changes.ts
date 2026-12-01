import { createHash } from "node:crypto";
import {
  hex16,
  type ReferenceAdded,
  type SpecialChange,
  type SymbolChange,
  symbolIdOf,
} from "@lanekeeper/protocol";
import type { ParsedFile, ParsedSymbol, SpecialFact } from "../parse/index.ts";
import { referenceResolver } from "./resolve.ts";
import type { IndexView } from "./symbol-index.ts";

const SUPPRESS = /lanekeeper-ignore\b(?:[\s:]+((?:R\d+[\s,]*)+))?/;
const COMMENT_ONLY = /^(\/\/|#|\/\*|--|\*)*$/;

/** Rules a suppression applies to; an empty list means all rules. */
type Suppressions = Map<number, string[]>;

/**
 * `// lanekeeper-ignore R2` on its own line covers that line and the next; written after code it covers only
 * its own line. Works with any comment syntax since it matches the text.
 */
export function parseSuppressions(content: string): Suppressions {
  const out: Suppressions = new Map();
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const m = SUPPRESS.exec(line);
    if (!m) continue;
    const rules = (m[1] ?? "").match(/R\d+/g) ?? [];
    out.set(i + 1, rules);
    if (COMMENT_ONLY.test(line.slice(0, m.index).trim())) out.set(i + 2, rules);
  }
  return out;
}

/** Rules a suppression comment covering `line` silences ("*" = all), or undefined when none does. */
function suppressedAt(s: Suppressions, line: number): string[] | undefined {
  const rules = s.get(line);
  if (rules === undefined) return undefined;
  return rules.length === 0 ? ["*"] : rules;
}

export interface FileDiffInput {
  laneId: string;
  path: string;
  /** Path of the old version (differs for renamed files). */
  oldPath?: string;
  before: ParsedFile | null;
  after: ParsedFile | null;
  afterContent: string | null;
  /** The lane's view (base index + lane files), for resolving new references. */
  view: IndexView;
  /** The base index, for resolving the old version's references. */
  baseView: IndexView;
}

export interface FileDiff {
  changes: SymbolChange[];
  /** Symbols only on one side, kept for cross-file rename/move pairing. */
  removed: ParsedSymbol[];
  added: ParsedSymbol[];
  /** Suppression comments on added symbols, applied once renames are paired. */
  suppressedSymbols: Map<string, string[]>;
  /** Every resolvable reference in the new version (filtered to new ones by `subtractRefs`). */
  refs: ReferenceAdded[];
  /** Keys of the references the old version already had. */
  baseRefKeys: string[];
  special: SpecialChange[];
}

/** What a reference points at, independent of where it sits (so moved or renamed code isn't "new"). */
export function refKeyOf(r: Pick<ReferenceAdded, "usage" | "resolved" | "targetName">): string {
  return `${r.usage ?? ""}|${r.resolved ?? `?${r.targetName}`}`;
}

/** References in `candidates` beyond those the base already had (multiset difference by target). */
export function subtractRefs(
  candidates: readonly ReferenceAdded[],
  baseKeys: readonly string[],
): ReferenceAdded[] {
  const counts = new Map<string, number>();
  for (const k of baseKeys) counts.set(k, (counts.get(k) ?? 0) + 1);
  const out: ReferenceAdded[] = [];
  for (const r of candidates) {
    const key = refKeyOf(r);
    const n = counts.get(key) ?? 0;
    if (n > 0) counts.set(key, n - 1);
    else out.push(r);
  }
  return out;
}

export function resolveAll(
  laneId: string,
  path: string,
  file: ParsedFile,
  view: IndexView,
): ReferenceAdded[] {
  const resolve = referenceResolver(file, view);
  const out: ReferenceAdded[] = [];
  for (const r of file.refs) {
    const res = resolve(r);
    if (!res) continue;
    const ref: ReferenceAdded = {
      laneId,
      fromSymbolId: r.enclosing ? symbolIdOf(file.lang, path, r.enclosing) : null,
      file: path,
      line: r.line,
      targetName: r.name,
      confidence: res.confidence,
      usage: r.kind,
    };
    if (res.resolved) ref.resolved = res.resolved;
    if (r.argCount !== undefined) ref.argCount = r.argCount;
    if (r.keywords) ref.keywords = r.keywords;
    out.push(ref);
  }
  return out;
}

function hashes(s: ParsedSymbol) {
  return { signatureHash: s.signatureHash, bodyHash: s.bodyHash };
}

export function symbolChange(
  laneId: string,
  s: ParsedSymbol,
  changeType: SymbolChange["changeType"],
  before?: ParsedSymbol,
): SymbolChange {
  const c: SymbolChange = { laneId, symbolId: s.id, kind: s.kind, changeType, exported: s.exported };
  if (before) c.before = hashes(before);
  if (changeType === "removed") c.before = hashes(s);
  else c.after = hashes(s);
  if (changeType !== "removed") {
    if (s.signatureText) c.signatureText = s.signatureText;
    c.range = s.range;
    if (s.arity) c.arityAfter = s.arity;
  }
  const arityBefore = changeType === "removed" ? s.arity : before?.arity;
  if (arityBefore) c.arityBefore = arityBefore;
  return c;
}

/**
 * Whether a shape change only adds members: the fixed part (type parameters, heritage, constructor) is the same,
 * every old member is still there unchanged, and every new one is declared optional (`?`). A plain new field, as
 * in JavaScript, still counts as a shape change: a subclass in another lane may declare the same name.
 */
export function additiveShape(before: ParsedSymbol["shape"], after: ParsedSymbol["shape"]): boolean {
  if (!before || !after || before.fixed !== after.fixed) return false;
  const now = new Set(after.members);
  if (!before.members.every((m) => now.has(m))) return false;
  const was = new Set(before.members);
  const added = after.members.filter((m) => !was.has(m));
  return added.length > 0 && added.every((m) => m.endsWith("?"));
}

export function specialChanges(
  path: string,
  before: ParsedFile | null,
  after: ParsedFile | null,
): SpecialChange[] {
  const out: SpecialChange[] = [];
  const factsBefore = before?.facts ?? [];
  const factsAfter = after?.facts ?? [];
  const of = <K extends SpecialFact["kind"]>(facts: readonly SpecialFact[], kind: K) =>
    facts.filter((f): f is Extract<SpecialFact, { kind: K }> => f.kind === kind);

  const hadMigration = new Set(of(factsBefore, "migration").map((m) => m.file));
  for (const m of of(factsAfter, "migration")) {
    if (!hadMigration.has(m.file))
      out.push({
        kind: "migration",
        file: m.file,
        dir: m.dir,
        seq: m.seq,
        seqType: m.seqType,
        tables: m.tables,
      });
  }
  const depKey = (d: { ecosystem: string; name: string }) => `${d.ecosystem}|${d.name}`;
  const depsBefore = new Map(of(factsBefore, "dependency").map((d) => [depKey(d), d]));
  const depsAfter = new Map(of(factsAfter, "dependency").map((d) => [depKey(d), d]));
  for (const [key, d] of depsAfter) {
    const old = depsBefore.get(key);
    if (old?.version === d.version) continue;
    out.push(
      old
        ? {
            kind: "dependency",
            file: path,
            ecosystem: d.ecosystem,
            name: d.name,
            before: old.version,
            after: d.version,
          }
        : { kind: "dependency", file: path, ecosystem: d.ecosystem, name: d.name, after: d.version },
    );
  }
  for (const [key, d] of depsBefore) {
    if (!depsAfter.has(key))
      out.push({ kind: "dependency", file: path, ecosystem: d.ecosystem, name: d.name, before: d.version });
  }
  if (of(factsAfter, "lockfile").length > 0 || of(factsBefore, "lockfile").length > 0)
    out.push({ kind: "lockfile", file: path });
  const envBefore = new Map(of(factsBefore, "env").map((e) => [e.name, e.valueHash]));
  for (const e of of(factsAfter, "env")) {
    if (envBefore.has(e.name) && envBefore.get(e.name) === e.valueHash) continue;
    out.push(
      e.valueHash === undefined
        ? { kind: "env", file: path, name: e.name }
        : { kind: "env", file: path, name: e.name, valueHash: e.valueHash },
    );
  }
  const routeKey = (r: { method: string; path: string }) => `${r.method.toUpperCase()} ${r.path}`;
  const routesBefore = new Set((before?.routes ?? []).map(routeKey));
  const seenRoutes = new Set<string>();
  for (const r of after?.routes ?? []) {
    const key = routeKey(r);
    if (routesBefore.has(key) || seenRoutes.has(key)) continue;
    seenRoutes.add(key);
    out.push({ kind: "route", file: path, method: r.method.toUpperCase(), path: r.path });
  }
  const readsBefore = new Set((before?.envReads ?? []).map((e) => e.name));
  const seenReads = new Set<string>();
  for (const e of after?.envReads ?? []) {
    if (readsBefore.has(e.name) || seenReads.has(e.name)) continue;
    seenReads.add(e.name);
    out.push({ kind: "env", file: path, name: e.name });
  }
  return out;
}

/** Changes in one file between the lane's base and its current (or projected) content. */
export function diffFile(input: FileDiffInput): FileDiff {
  const { laneId, path, before, after, view } = input;
  const result: FileDiff = {
    changes: [],
    removed: [],
    added: [],
    suppressedSymbols: new Map(),
    refs: [],
    baseRefKeys: [],
    special: specialChanges(path, before, after),
  };
  if (before?.skipped || after?.skipped) return result;
  const supp = input.afterContent ? parseSuppressions(input.afterContent) : new Map<number, string[]>();
  const partial = before?.partial === true || after?.partial === true;

  const beforeSyms = new Map((before?.symbols ?? []).map((s) => [s.qualifiedName, s]));
  const afterSyms = new Map((after?.symbols ?? []).map((s) => [s.qualifiedName, s]));
  for (const [name, a] of afterSyms) {
    const silenced = suppressedAt(supp, a.range.startLine);
    const b = beforeSyms.get(name);
    let change: SymbolChange | null = null;
    if (b && b.id === a.id) {
      if (b.signatureHash !== a.signatureHash) {
        change = symbolChange(laneId, a, "signature_changed", b);
        if (additiveShape(b.shape, a.shape)) change.additive = true;
      } else if (b.bodyHash !== a.bodyHash) change = symbolChange(laneId, a, "body_changed", b);
    } else if (!partial) {
      result.added.push(a);
      if (silenced) result.suppressedSymbols.set(a.id, silenced);
    }
    if (change) {
      if (silenced) change.suppressedRules = silenced;
      result.changes.push(change);
    }
  }
  if (!partial) {
    // A renamed file (R) gives every symbol a new id; both sides are kept for move pairing.
    for (const [name, b] of beforeSyms) {
      const a = afterSyms.get(name);
      if (!a || a.id !== b.id) result.removed.push(b);
    }
  }

  if (after) {
    result.refs = resolveAll(laneId, path, after, view);
    for (const r of result.refs) {
      const silenced = suppressedAt(supp, r.line);
      if (silenced) r.suppressedRules = silenced;
    }
  }
  if (before)
    result.baseRefKeys = resolveAll(laneId, input.oldPath ?? path, before, input.baseView).map(refKeyOf);
  return result;
}

// ---------------------------------------------------------------------------------------------------------
// Rename / move pairing

const TOKEN = /[A-Za-z_$][\w$]*|\d+|[^\s\w]/g;

function bodyTokens(content: string | undefined, s: ParsedSymbol): Set<string> {
  if (!content) return new Set();
  const text = content
    .split("\n")
    .slice(s.range.startLine - 1, s.range.endLine)
    .join("\n");
  const tokens = new Set(text.match(TOKEN) ?? []);
  tokens.delete(s.name);
  return tokens;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter || 1);
}

const MIN_RENAME_TOKENS = 8;

/**
 * Pairs removed and added symbols of the same kind whose bodies match (equal hash, or token Jaccard ≥ 0.85)
 * into `renamed` (same file) / `moved` (other file); the rest become `removed` / `added`.
 */
export function pairRenames(
  laneId: string,
  removed: readonly ParsedSymbol[],
  added: readonly ParsedSymbol[],
  contents: { before: (path: string) => string | undefined; after: (path: string) => string | undefined },
  suppressed: ReadonlyMap<string, string[]> = new Map(),
): SymbolChange[] {
  const out: SymbolChange[] = [];
  const free = new Set(added);
  const tokenCache = new Map<ParsedSymbol, Set<string>>();
  const tokens = (s: ParsedSymbol, side: "before" | "after") => {
    let t = tokenCache.get(s);
    if (!t) {
      t = bodyTokens(contents[side](s.file), s);
      tokenCache.set(s, t);
    }
    return t;
  };
  for (const r of removed) {
    const rt = tokens(r, "before");
    let best: ParsedSymbol | null = null;
    let bestScore = 0;
    if (rt.size >= MIN_RENAME_TOKENS) {
      for (const a of free) {
        if (a.kind !== r.kind || a.qualifiedName.includes(".") !== r.qualifiedName.includes(".")) continue;
        const score = a.bodyHash === r.bodyHash ? 1 : jaccard(rt, tokens(a, "after"));
        const sameFileBonus = a.file === r.file ? 0.001 : 0;
        if (score >= 0.85 && score + sameFileBonus > bestScore) {
          best = a;
          bestScore = score + sameFileBonus;
        }
      }
    }
    if (best) {
      free.delete(best);
      const c = symbolChange(laneId, r, "removed");
      c.changeType = best.file === r.file ? "renamed" : "moved";
      c.renamedTo = best.id;
      c.after = hashes(best);
      if (best.arity) c.arityAfter = best.arity;
      const silenced = suppressed.get(best.id);
      if (silenced) c.suppressedRules = silenced;
      out.push(c);
    } else out.push(symbolChange(laneId, r, "removed"));
  }
  for (const a of free) {
    const c = symbolChange(laneId, a, "added");
    const silenced = suppressed.get(a.id);
    if (silenced) c.suppressedRules = silenced;
    out.push(c);
  }
  return out;
}

export function contentKey(content: string): string {
  return hex16(content);
}

/**
 * The id git gives a blob of `content` (SHA-1 of `blob <bytes>\0<content>`), so a parse of pending content is
 * found again under the same key once the file is written and snapshotted. Git filters (autocrlf, clean) that
 * change the stored bytes only cost the cache hit.
 */
export function gitBlobOid(content: string): string {
  return createHash("sha1")
    .update(`blob ${Buffer.byteLength(content)}\0`)
    .update(content)
    .digest("hex");
}
