import {
  type Arity,
  type Claim,
  type Clash,
  type ClashLocation,
  claimTargetText,
  clashId,
  type FileChange,
  hex16,
  type LaneChangeSet,
  parseSymbolId,
  type ReferenceAdded,
  type RuleId,
  SEVERITY_RANK,
  type Severity,
  type SpecialChange,
  type SymbolChange,
} from "@lanekeeper/protocol";
import { type RulesConfig, TIER2_LANGS } from "./config.ts";
import { compileGlob } from "./glob.ts";

export interface LaneInfo {
  id: string;
  /** Human label: workspace directory or branch name (e.g. "moscow"). */
  label: string;
  baseRef?: string;
  createdAt?: string;
}

export interface DetectOptions {
  now?: string;
  lanes?: LaneInfo[];
  /**
   * Conflicted paths from `git merge-tree` per lane pair (key: pairKey). When a pair has an entry it is the
   * authority for text overlap: listed paths are real conflicts, anything else merges cleanly.
   */
  mergeConflicts?: ReadonlyMap<string, readonly string[]>;
  /** Clashes from the previous run, to carry firstSeenAt and acknowledgement state. */
  previous?: readonly Clash[];
  /**
   * Compare only what involves these lanes (the team room recomputes after a change): lane pairs with one of
   * `lanes`, claims against the edits of `lanes`, and the claims held by `claimLanes` against every lane (an R5
   * clash depends on the claim and the other lane's edits, not on the claiming lane's own edits), and the claims
   * with an id in `claims` against every lane.
   */
  only?: { lanes: ReadonlySet<string>; claimLanes?: ReadonlySet<string>; claims?: ReadonlySet<string> };
  /** Most clashes each rule reports for one lane pair (the room bounds its state; unbounded by default). */
  maxPerPair?: number;
  /** Most uses, files and locations a clash lists (the room bounds message sizes; unbounded by default). */
  maxListed?: number;
}

/** A clash before ids, config and state are applied. */
interface Draft {
  rule: RuleId;
  severity: Severity;
  confidence: number;
  lanes: [string, string];
  symbols: string[];
  files: string[];
  summary: string;
  detail: string;
  suggestion: string;
  locations?: ClashLocation[];
  /** Parts that make the clash id unique beyond rule and lanes (symbols, claim id, file, key). */
  key: string[];
  /** Inputs that produced the clash; acknowledgements lapse when they change. */
  inputs: string;
}

export function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

const CALLABLE = new Set(["function", "method"]);
const EDITS = new Set(["body_changed", "signature_changed"]);
const GONE = new Set(["removed", "renamed", "moved"]);

function shortName(symbolId: string): string {
  const qualified = parseSymbolId(symbolId)?.qualifiedName ?? symbolId;
  const dot = qualified.lastIndexOf(".");
  return dot >= 0 && !qualified.startsWith("#", dot + 1) ? qualified.slice(dot + 1) : qualified;
}

function fileOf(symbolId: string): string {
  return parseSymbolId(symbolId)?.file ?? symbolId;
}

function dirname(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

function at(r: { file: string; line: number }): string {
  return `${r.file}:${r.line}`;
}

export function detectClashes(
  changeSets: readonly LaneChangeSet[],
  claims: readonly Claim[],
  config: RulesConfig,
  opts: DetectOptions = {},
): Clash[] {
  const now = opts.now ?? new Date().toISOString();
  const info = new Map((opts.lanes ?? []).map((l) => [l.id, l]));
  const label = (id: string) => info.get(id)?.label ?? id;
  const sets = [...changeSets].sort((a, b) => (a.laneId < b.laneId ? -1 : 1));
  const drafts: Draft[] = [];

  const ctx: Ctx = {
    label,
    mergeConflicts: opts.mergeConflicts,
    limit: opts.maxPerPair ?? Number.POSITIVE_INFINITY,
    listed: opts.maxListed ?? Number.POSITIVE_INFINITY,
  };
  const only = opts.only?.lanes;
  for (let i = 0; i < sets.length; i++) {
    for (let j = i + 1; j < sets.length; j++) {
      const a = sets[i]!;
      const b = sets[j]!;
      if (only && !only.has(a.laneId) && !only.has(b.laneId)) continue;
      const baseA = info.get(a.laneId)?.baseRef;
      const baseB = info.get(b.laneId)?.baseRef;
      if (baseA && baseB && baseA !== baseB) continue;
      drafts.push(...apiRules(a, b, ctx), ...apiRules(b, a, ctx));
      drafts.push(...sameSymbol(a, b, ctx), ...textOverlap(a, b, ctx), ...specialRules(a, b, ctx));
    }
  }
  const inScope = (claim: Claim, set: LaneChangeSet) =>
    !opts.only ||
    opts.only.lanes.has(set.laneId) ||
    (opts.only.claims?.has(claim.id) ?? false) ||
    (opts.only.claimLanes?.has(claim.laneId) ?? false);
  drafts.push(...claimConflicts(sets, claims, now, ctx, inScope));
  return finalize(drafts, config, now, opts.previous ?? []);
}

interface Ctx {
  label: (id: string) => string;
  mergeConflicts: ReadonlyMap<string, readonly string[]> | undefined;
  /** Most drafts one rule reports for one pair. */
  limit: number;
  /** Most items one draft lists. */
  listed: number;
}

/** Up to `max` items joined for a message, saying how many more there are. */
function listed<T>(items: readonly T[], max: number, show: (x: T) => string): string {
  const shown = items.slice(0, max).map(show).join(", ");
  return items.length > max ? `${shown} and ${items.length - max} more` : shown;
}

// ---------------------------------------------------------------------------------------------------------
// R2, R3, R6: lane `x` changes or removes an API that lane `y` starts using.

/** A change another lane's new uses can break (R2, R3, R6), with its rule and the name uses match it by. */
interface ApiChange {
  change: SymbolChange;
  rule: RuleId;
  short: string;
}

interface LaneIndex {
  byResolved: Map<string, ReferenceAdded[]>;
  /** Unresolved references matched by unique name (confidence ≥ 0.8). */
  byName: Map<string, ReferenceAdded[]>;
  changes: Map<string, SymbolChange>;
  /** Every change per symbol id, in order. */
  bySymbol: Map<string, SymbolChange[]>;
  /** Body and signature edits per symbol id, in order (R1). */
  edits: Map<string, SymbolChange[]>;
  /** Signature changes and removals not silenced for their rule, in order, and their positions by id and name. */
  api: ApiChange[];
  apiBySymbol: Map<string, number[]>;
  apiByName: Map<string, number[]>;
  /** Files per path, in order (a path normally appears once). */
  files: Map<string, FileChange[]>;
}

const laneIndexes = new WeakMap<LaneChangeSet, LaneIndex>();

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/**
 * Per-lane lookup tables, built once per change set instead of rescanning for every symbol and pair: comparing two
 * lanes then costs about the smaller lane's size, so one lane's update is compared with a whole room cheaply.
 */
function laneIndex(set: LaneChangeSet): LaneIndex {
  let index = laneIndexes.get(set);
  if (!index) {
    index = {
      byResolved: new Map(),
      byName: new Map(),
      changes: new Map(set.symbolChanges.map((c) => [c.symbolId, c])),
      bySymbol: new Map(),
      edits: new Map(),
      api: [],
      apiBySymbol: new Map(),
      apiByName: new Map(),
      files: new Map(),
    };
    for (const r of set.referencesAdded) {
      const [map, key] =
        r.resolved !== undefined ? [index.byResolved, r.resolved] : [index.byName, r.targetName];
      if (r.resolved === undefined && r.confidence < 0.8) continue;
      push(map, key, r);
    }
    for (const change of set.symbolChanges) {
      push(index.bySymbol, change.symbolId, change);
      if (EDITS.has(change.changeType)) push(index.edits, change.symbolId, change);
      const isSig = change.changeType === "signature_changed";
      if (!isSig && !GONE.has(change.changeType)) continue;
      const rule: RuleId = !isSig ? "R3" : CALLABLE.has(change.kind) ? "R2" : "R6";
      // A shape that only gained members still accepts every use of the old one.
      if (rule === "R6" && change.additive) continue;
      if (silenced(change, rule)) continue;
      const short = shortName(change.symbolId);
      push(index.apiBySymbol, change.symbolId, index.api.length);
      push(index.apiByName, short, index.api.length);
      index.api.push({ change, rule, short });
    }
    for (const f of set.files) push(index.files, f.path, f);
    laneIndexes.set(set, index);
  }
  return index;
}

/**
 * The API changes of `x` that `y` adds uses of, in `x`'s order: looked up from whichever side is smaller, so a
 * large lane compared with many small ones costs the small ones' size each time.
 */
function apiCandidates(x: LaneIndex, y: LaneIndex): ApiChange[] {
  if (x.api.length <= y.byResolved.size + y.byName.size)
    return x.api.filter((a) => y.byResolved.has(a.change.symbolId) || y.byName.has(a.short));
  const hits = new Set<number>();
  for (const key of y.byResolved.keys()) for (const i of x.apiBySymbol.get(key) ?? []) hits.add(i);
  for (const key of y.byName.keys()) for (const i of x.apiByName.get(key) ?? []) hits.add(i);
  return [...hits].sort((a, b) => a - b).map((i) => x.api[i]!);
}

function fits(arity: Arity, n: number, keywords?: readonly string[]): boolean {
  if (n < arity.min || (arity.max !== null && n > arity.max)) return false;
  // A keyword the new signature no longer accepts breaks the call (Python), whatever the count.
  const accepted = arity.keywords;
  if (keywords && accepted && !keywords.every((k) => accepted.includes(k))) return false;
  // Python: positional arguments fill the required positional parameters from the left; each one past them must be
  // named (a positional-only one, "", can't be), as must every required keyword-only one.
  const named = keywords ?? [];
  const unfilled = (arity.requiredPositional ?? []).slice(Math.max(0, n - named.length));
  return [...unfilled, ...(arity.requiredKeywords ?? [])].every((p) => p !== "" && named.includes(p));
}

/** The new arity accepts every argument count the old one did, so existing-style uses keep working. */
function widens(
  before: { min: number; max: number | null },
  after: { min: number; max: number | null },
): boolean {
  return after.min <= before.min && (after.max === null || (before.max !== null && after.max >= before.max));
}

/**
 * A callable's signature change that every existing call still fits: the new arity accepts every argument count the
 * old one did and every keyword it accepted (Python). An unknown arity on either side doesn't count as fitting.
 */
export function callersStillFit(change: Pick<SymbolChange, "arityBefore" | "arityAfter">): boolean {
  const { arityBefore: before, arityAfter: after } = change;
  if (!before || !after || !widens(before, after)) return false;
  // null keywords: any keyword accepted (**kwargs) or not tracked (JS/TS, where calls are positional).
  if (!after.keywords) return true;
  if (!before.keywords) return false;
  return before.keywords.every((k) => after.keywords!.includes(k));
}

/** True when a `lanekeeper-ignore` comment on the item covers `rule`. */
function silenced(item: { suppressedRules?: string[] | undefined }, rule: RuleId): boolean {
  return item.suppressedRules?.some((r) => r === "*" || r === rule) ?? false;
}

/**
 * Constructor calls of a class (`Cls(...)`, `new Cls(...)`) that the new constructor no longer accepts but the
 * old one did (a call that never fitted isn't the other lane's doing).
 */
function brokenConstructions(change: SymbolChange, refs: readonly ReferenceAdded[]): ReferenceAdded[] {
  const { arityBefore: before, arityAfter: after } = change;
  if (change.kind !== "class" || !after) return [];
  return refs.filter(
    (r) =>
      (r.usage === "call" || r.usage === "new") &&
      r.argCount !== undefined &&
      !fits(after, r.argCount, r.keywords) &&
      (!before || fits(before, r.argCount, r.keywords)),
  );
}

/**
 * The API change behind an R2/R3/R6 clash and the uses in the other lane it breaks, chosen exactly as detection
 * chose them (the same index, confidence and silencing), so a repair brief and the clash it fixes always agree.
 * Calls that still fit a changed signature are left out. Null when the clash isn't one of these between the sets.
 */
export function clashUses(
  clash: Pick<Clash, "rule" | "lanes" | "symbols">,
  sets: readonly LaneChangeSet[],
): { change: SymbolChange; changer: string; user: string; uses: ReferenceAdded[] } | null {
  if (clash.rule !== "R2" && clash.rule !== "R3" && clash.rule !== "R6") return null;
  const [changer, user] = clash.lanes;
  const x = sets.find((s) => s.laneId === changer);
  const y = sets.find((s) => s.laneId === user);
  const symbolId = clash.symbols[0];
  if (!x || !y || symbolId === undefined) return null;
  const xi = laneIndex(x);
  const yi = laneIndex(y);
  const api = (xi.apiBySymbol.get(symbolId) ?? []).map((i) => xi.api[i]!)[0];
  if (!api) return null;
  const { change, rule, short } = api;
  const refs = [...(yi.byResolved.get(symbolId) ?? []), ...(yi.byName.get(short) ?? [])].filter(
    (r) => !(change.renamedTo && r.resolved === change.renamedTo) && !silenced(r, rule),
  );
  let uses = refs;
  if (!GONE.has(change.changeType) && CALLABLE.has(change.kind) && change.arityAfter) {
    const after = change.arityAfter;
    const before = change.arityBefore;
    uses = refs.filter((r) =>
      r.argCount !== undefined
        ? !fits(after, r.argCount, r.keywords)
        : !(before !== undefined && widens(before, after)),
    );
  } else if (clash.rule === "R2" && !CALLABLE.has(change.kind)) uses = brokenConstructions(change, refs);
  return uses.length ? { change, changer, user, uses } : null;
}

function apiRules(x: LaneChangeSet, y: LaneChangeSet, ctx: Ctx): Draft[] {
  const out: Draft[] = [];
  const xi = laneIndex(x);
  const yi = laneIndex(y);
  for (const { change, rule, short: name } of apiCandidates(xi, yi)) {
    if (out.length >= ctx.limit) break;
    const isSig = change.changeType === "signature_changed";
    const refs = [...(yi.byResolved.get(change.symbolId) ?? []), ...(yi.byName.get(name) ?? [])].filter(
      (r) => !(change.renamedTo && r.resolved === change.renamedTo) && !silenced(r, rule),
    );
    if (refs.length === 0) continue;
    const mirror = yi.changes.get(change.symbolId);
    if (isSig && mirror?.after?.signatureHash === change.after?.signatureHash) continue;
    const lx = ctx.label(x.laneId);
    const ly = ctx.label(y.laneId);
    const refConfidence = Math.min(
      0.95,
      refs.reduce((m, r) => Math.max(m, r.confidence), 0),
    );
    const first = refs[0]!;
    const uses = listed(refs, ctx.listed, at);
    const shown = refs.slice(0, ctx.listed);
    const locations: ClashLocation[] = [
      change.range
        ? { laneId: x.laneId, file: fileOf(change.symbolId), line: change.range.startLine }
        : { laneId: x.laneId, file: fileOf(change.symbolId) },
      ...shown.map((r) => ({ laneId: y.laneId, file: r.file, line: r.line })),
    ];
    const base = {
      lanes: [x.laneId, y.laneId] as [string, string],
      symbols: [change.symbolId],
      files: unique([fileOf(change.symbolId), ...shown.map((r) => r.file)]),
      locations,
      key: [change.symbolId],
      inputs: JSON.stringify([change.changeType, change.after, change.renamedTo, refs.map(at)]),
    };
    const broken = brokenConstructions(change, refs);
    if (GONE.has(change.changeType)) {
      const target = change.renamedTo;
      const verb = change.changeType;
      const where = target
        ? ` to ${shortName(target)}${change.changeType === "moved" ? ` (${fileOf(target)})` : ""}`
        : "";
      out.push({
        ...base,
        rule: "R3",
        severity: "high",
        confidence: refConfidence,
        summary: `${name} is ${verb}${where} in lane ${lx}, but lane ${ly} adds a use of it at ${at(first)}.`,
        detail: `Lane ${lx} ${verb} ${change.symbolId}${where}. Lane ${ly} uses ${name} at ${uses}.`,
        suggestion: target
          ? `Use ${shortName(target)} from ${fileOf(target)} instead of ${name} at ${at(first)}, or coordinate with lane ${lx}.`
          : `Don't depend on ${name} at ${at(first)}; it no longer exists in lane ${lx}. Coordinate before merging.`,
      });
    } else if (CALLABLE.has(change.kind)) {
      // A use fits when its argument count suits the new arity, or — for uses without a count (passing the
      // function as a value) — when the new arity still accepts everything the old one did.
      const after = change.arityAfter;
      const before = change.arityBefore;
      const compatible =
        after !== undefined &&
        refs.every((r) =>
          r.argCount !== undefined
            ? fits(after, r.argCount, r.keywords)
            : before !== undefined && widens(before, after),
        );
      const newSig = change.signatureText ? `: ${change.signatureText}` : "";
      out.push({
        ...base,
        rule: "R2",
        severity: compatible ? "warn" : "high",
        confidence: compatible ? 0.6 : refConfidence,
        summary: compatible
          ? `${name}'s signature is changing in lane ${lx}; the new call at ${at(first)} in lane ${ly} may still fit it.`
          : `${name}'s signature is changing in lane ${lx}; the new call at ${at(first)} in lane ${ly} uses the old form.`,
        detail: `Lane ${lx} changes ${change.symbolId}${newSig}. Lane ${ly} adds ${refs.length === 1 ? "a use" : `${refs.length} uses`} at ${uses}.`,
        suggestion: `Update the call at ${at(first)} to the new signature of ${name}, or coordinate with lane ${lx} before merging.`,
      });
    } else if (broken.length > 0) {
      const newSig = change.signatureText ? `: ${change.signatureText}` : "";
      out.push({
        ...base,
        rule: "R2",
        severity: "high",
        confidence: broken.reduce((m, r) => Math.min(m, r.confidence), 0.95),
        summary: `${name}'s constructor is changing in lane ${lx}; the new construction at ${at(broken[0]!)} in lane ${ly} uses the old form.`,
        detail: `Lane ${lx} changes the constructor of ${change.symbolId}${newSig}. Lane ${ly} constructs it at ${listed(broken, ctx.listed, at)}.`,
        suggestion: `Update ${name}(…) at ${at(broken[0]!)} to the new constructor, or coordinate with lane ${lx} before merging.`,
      });
    } else {
      out.push({
        ...base,
        rule: "R6",
        severity: "warn",
        confidence: Math.min(0.8, refConfidence),
        summary: `The shape of ${change.kind} ${name} is changing in lane ${lx}; lane ${ly} starts using it at ${at(first)}.`,
        detail: `Lane ${lx} changes the definition of ${change.symbolId}. Lane ${ly} uses it at ${uses}.`,
        suggestion: `Check the new shape of ${name} in lane ${lx} before relying on its fields at ${at(first)}.`,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// R1: both lanes edit the same symbol.

function sameSymbol(a: LaneChangeSet, b: LaneChangeSet, ctx: Ctx): Draft[] {
  const out: Draft[] = [];
  const aEdits = laneIndex(a).edits;
  const bEdits = laneIndex(b).edits;
  for (const id of (aEdits.size <= bEdits.size ? aEdits : bEdits).keys()) {
    if (out.length >= ctx.limit) break;
    // b's last edit of the symbol against a's first edit that differs from it.
    const cb = bEdits.get(id)?.at(-1);
    if (!cb || silenced(cb, "R1")) continue;
    const ca = aEdits
      .get(id)
      ?.find(
        (c) =>
          !silenced(c, "R1") &&
          !(c.after?.signatureHash === cb.after?.signatureHash && c.after?.bodyHash === cb.after?.bodyHash),
      );
    if (!ca) continue;
    const bothSig = ca.changeType === "signature_changed" && cb.changeType === "signature_changed";
    const name = shortName(ca.symbolId);
    const la = ctx.label(a.laneId);
    const lb = ctx.label(b.laneId);
    out.push({
      rule: "R1",
      severity: bothSig ? "high" : "warn",
      confidence: 0.9,
      lanes: [a.laneId, b.laneId],
      symbols: [ca.symbolId],
      files: [fileOf(ca.symbolId)],
      summary: `Lanes ${la} and ${lb} are both changing ${name}${bothSig ? "'s signature" : ""}.`,
      detail: `Lane ${la}: ${ca.changeType.replace("_", " ")}. Lane ${lb}: ${cb.changeType.replace("_", " ")}. Symbol ${ca.symbolId}.`,
      suggestion: `Coordinate on ${name}: keep your change minimal, or wait for the other lane (${la}/${lb}) to merge first.`,
      key: [ca.symbolId],
      inputs: JSON.stringify([ca.after, cb.after]),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// R4: overlapping edits to the same lines.

/**
 * A hunk as a closed interval between line boundaries: changing lines s..e covers [s-½, e+½]; inserting after
 * line n is the point n+½. Two hunks conflict in git exactly when these intervals touch, i.e. no unchanged line
 * separates them.
 */
function span(h: { oldStart: number; oldLines: number }): [number, number] {
  return h.oldLines === 0
    ? [h.oldStart + 0.5, h.oldStart + 0.5]
    : [h.oldStart - 0.5, h.oldStart + h.oldLines - 0.5];
}

const spanCache = new WeakMap<FileChange, Float64Array>();

/** A file's hunk spans sorted and merged where they touch, as [start0, end0, start1, end1, …] (computed once). */
function mergedSpans(f: FileChange): Float64Array {
  let merged = spanCache.get(f);
  if (!merged) {
    const sorted = f.hunks.map(span).sort((x, y) => x[0] - y[0]);
    const out: number[] = [];
    for (const [s, e] of sorted) {
      if (out.length > 0 && s <= out[out.length - 1]!)
        out[out.length - 1] = Math.max(out[out.length - 1]!, e);
      else out.push(s, e);
    }
    merged = Float64Array.from(out);
    spanCache.set(f, merged);
  }
  return merged;
}

/** Whether two files' edits touch: one sweep over both sorted span lists, stopping at the first contact. */
function filesOverlap(fa: FileChange, fb: FileChange): boolean {
  if (fa.status === "D" && fb.status === "D") return false;
  // Both lanes end with the same file: git merges identical changes without a conflict.
  if (fa.contentHash !== undefined && fa.contentHash === fb.contentHash) return false;
  if (fa.status === "D" || fb.status === "D" || (fa.status === "A" && fb.status === "A")) return true;
  const a = mergedSpans(fa);
  const b = mergedSpans(fb);
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i + 1]! < b[j]!) i += 2;
    else if (b[j + 1]! < a[i]!) j += 2;
    else return true;
  }
  return false;
}

function textOverlap(a: LaneChangeSet, b: LaneChangeSet, ctx: Ctx): Draft[] {
  const la = ctx.label(a.laneId);
  const lb = ctx.label(b.laneId);
  const draft = (file: string, confirmed: boolean, hunks: unknown = null): Draft => ({
    rule: "R4",
    severity: confirmed ? "high" : "warn",
    confidence: confirmed ? 1 : 0.7,
    lanes: [a.laneId, b.laneId],
    symbols: [],
    files: [file],
    summary: confirmed
      ? `Lanes ${la} and ${lb} have conflicting edits in ${file}; git cannot merge them.`
      : `Lanes ${la} and ${lb} are editing the same lines in ${file}.`,
    detail: confirmed
      ? `git merge-tree reports a conflict in ${file}.`
      : `Both lanes change overlapping or adjacent lines of ${file}.`,
    suggestion: `Lanes ${la} and ${lb} are editing the same lines in ${file}; keep your edit small or let one lane merge first.`,
    key: [file],
    inputs: JSON.stringify([file, confirmed, hunks]),
  });
  const conflicts = ctx.mergeConflicts?.get(pairKey(a.laneId, b.laneId));
  if (conflicts) return conflicts.slice(0, ctx.limit).map((f) => draft(f, true));
  if (a.baseCommit !== b.baseCommit) return [];
  const aFiles = laneIndex(a).files;
  const bFiles = laneIndex(b).files;
  const out: Draft[] = [];
  for (const path of (aFiles.size <= bFiles.size ? aFiles : bFiles).keys()) {
    if (out.length >= ctx.limit) break;
    // b's last entry for the path against a's first entry that overlaps it.
    const fb = bFiles.get(path)?.at(-1);
    const fa = fb && aFiles.get(path)?.find((f) => filesOverlap(f, fb));
    if (fa && fb) out.push(draft(fa.path, false, [fa.hunks, fb.hunks]));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// R7, R8, R9: migrations, dependencies, lockfiles, routes and env vars.

/** Normalizes route parameter syntaxes (`:id`, `{id}`, `[id]`, `<int:id>`) and slashes for comparison. */
export function normalizeRoutePath(path: string): string {
  const parts = path
    .split("/")
    .filter((p) => p !== "")
    .map((p) => (/^(:.+|\{.+\}|\[.+\]|<.+>|\*.*)$/.test(p) ? ":param" : p));
  return `/${parts.join("/")}`;
}

/** Workspace package a file belongs to, so two services may each own `GET /health`. */
function routeScope(file: string): string {
  const m = /^((?:packages|apps|services|libs)\/[^/]+)\//.exec(file);
  return m ? m[1]! : "";
}

type Of<K extends SpecialChange["kind"]> = Extract<SpecialChange, { kind: K }>;

function specials<K extends SpecialChange["kind"]>(set: LaneChangeSet, kind: K): Of<K>[] {
  return set.special.filter((s): s is Of<K> => s.kind === kind);
}

interface MigrationIndex {
  list: Of<"migration">[];
  /** Positions in `list` by directory and sequence, and (timestamp migrations) by directory and table. */
  bySeq: Map<string, number[]>;
  byTable: Map<string, number[]>;
}

const migrationIndexes = new WeakMap<LaneChangeSet, MigrationIndex>();

function migrationIndex(set: LaneChangeSet): MigrationIndex {
  let index = migrationIndexes.get(set);
  if (!index) {
    index = { list: specials(set, "migration"), bySeq: new Map(), byTable: new Map() };
    index.list.forEach((m, i) => {
      const dir = m.dir ?? dirname(m.file);
      push(index!.bySeq, `${dir}\0${m.seq}`, i);
      if (m.seqType === "timestamp")
        for (const t of new Set(m.tables)) push(index!.byTable, `${dir}\0${t}`, i);
    });
    migrationIndexes.set(set, index);
  }
  return index;
}

function specialRules(a: LaneChangeSet, b: LaneChangeSet, ctx: Ctx): Draft[] {
  const la = ctx.label(a.laneId);
  const lb = ctx.label(b.laneId);
  const lanes: [string, string] = [a.laneId, b.laneId];
  const out: Draft[] = [];

  const migrationsB = migrationIndex(b);
  for (const ma of specials(a, "migration")) {
    if (out.length >= ctx.limit) break;
    const dirA = ma.dir ?? dirname(ma.file);
    // Only b's migrations that can clash with this one: the same sequence, or (timestamps) a shared table.
    const candidates = new Set(migrationsB.bySeq.get(`${dirA}\0${ma.seq}`));
    if (ma.seqType === "timestamp")
      for (const t of ma.tables)
        for (const i of migrationsB.byTable.get(`${dirA}\0${t}`) ?? []) candidates.add(i);
    for (const i of [...candidates].sort((x, y) => x - y)) {
      const mb = migrationsB.list[i]!;
      const shared = ma.tables.filter((t) => mb.tables.includes(t));
      if (ma.seq === mb.seq) {
        out.push({
          rule: "R7",
          severity: "high",
          confidence: 0.95,
          lanes,
          symbols: [`migration:${dirA}#${ma.seq}`],
          files: unique([ma.file, mb.file]),
          summary: `Both lanes add migration ${ma.seq} in ${dirA} (${ma.file} in ${la}, ${mb.file} in ${lb}).`,
          detail: `Two migrations with the same sequence cannot both apply in order.`,
          suggestion: `Renumber your migration after the other lane merges, so ${dirA} keeps one ${ma.seq}.`,
          key: [`${dirA}#${ma.seq}`],
          inputs: JSON.stringify([ma.file, mb.file]),
        });
      } else {
        // Not the same sequence, so a candidate only because both are timestamps that change a shared table.
        out.push({
          rule: "R7",
          severity: "warn",
          confidence: 0.7,
          lanes,
          symbols: shared.map((t) => `table:${t}`),
          files: unique([ma.file, mb.file]),
          summary: `Lanes ${la} and ${lb} both add migrations that change table ${shared.join(", ")}.`,
          detail: `${ma.file} (${la}) and ${mb.file} (${lb}) run in timestamp order; check they don't depend on each other.`,
          suggestion: `Check the combined migration order for ${shared.join(", ")} before merging.`,
          key: [`${dirA}#${ma.seq}#${mb.seq}`],
          inputs: JSON.stringify([ma.file, mb.file, shared]),
        });
      }
    }
  }

  const depsB = new Map(specials(b, "dependency").map((d) => [`${d.file}|${d.ecosystem}|${d.name}`, d]));
  for (const da of specials(a, "dependency")) {
    const db = depsB.get(`${da.file}|${da.ecosystem}|${da.name}`);
    if (!db || db.after === da.after) continue;
    const va = da.after ?? "removed";
    const vb = db.after ?? "removed";
    out.push({
      rule: "R8",
      severity: "warn",
      confidence: 0.9,
      lanes,
      symbols: [`dep:${da.ecosystem}:${da.name}`],
      files: [da.file],
      summary: `Both lanes change ${da.name} in ${da.file} (${va} in ${la} vs ${vb} in ${lb}).`,
      detail: `Lane ${la} sets ${da.name} to ${va}; lane ${lb} sets it to ${vb}.`,
      suggestion: `Agree on one version of ${da.name} before merging, then regenerate the lockfile once.`,
      key: [`${da.file}#${da.ecosystem}:${da.name}`],
      inputs: JSON.stringify([va, vb]),
    });
  }
  const locksB = new Set(specials(b, "lockfile").map((l) => l.file));
  for (const lock of specials(a, "lockfile")) {
    if (!locksB.has(lock.file)) continue;
    out.push({
      rule: "R8",
      severity: "warn",
      confidence: 0.9,
      lanes,
      symbols: [],
      files: [lock.file],
      summary: `Lanes ${la} and ${lb} both modify ${lock.file}.`,
      detail: `Lockfile edits from two lanes almost always conflict.`,
      suggestion: `After one lane merges, rebase and regenerate ${lock.file} instead of merging it by hand.`,
      key: [lock.file],
      inputs: lock.file,
    });
  }

  const routesB = new Map(
    specials(b, "route").map((r) => [
      `${routeScope(r.file)}|${r.method.toUpperCase()} ${normalizeRoutePath(r.path)}`,
      r,
    ]),
  );
  for (const ra of specials(a, "route")) {
    const route = `${ra.method.toUpperCase()} ${normalizeRoutePath(ra.path)}`;
    const rb = routesB.get(`${routeScope(ra.file)}|${route}`);
    if (!rb) continue;
    out.push({
      rule: "R9",
      severity: "warn",
      confidence: 0.85,
      lanes,
      symbols: [`route:${route}`],
      files: unique([ra.file, rb.file]),
      summary: `Both lanes add ${ra.method.toUpperCase()} ${ra.path} (${ra.file} in ${la}, ${rb.file} in ${lb}).`,
      detail: `Two handlers for one route: only one will win at runtime.`,
      suggestion: `Pick one handler for ${route}; lanes ${la} and ${lb} should agree which one stays.`,
      key: [`${routeScope(ra.file)}|${route}`],
      inputs: JSON.stringify([ra.file, rb.file]),
    });
  }

  const envB = new Map(specials(b, "env").map((e) => [`${dirname(e.file)}|${e.name}`, e]));
  for (const ea of specials(a, "env")) {
    const eb = envB.get(`${dirname(ea.file)}|${ea.name}`);
    if (!eb || !ea.valueHash || !eb.valueHash || ea.valueHash === eb.valueHash) continue;
    out.push({
      rule: "R9",
      severity: "warn",
      confidence: 0.85,
      lanes,
      symbols: [`env:${ea.name}`],
      files: unique([ea.file, eb.file]),
      summary: `Both lanes declare ${ea.name} in ${ea.file} with different values.`,
      detail: `Lanes ${la} and ${lb} give ${ea.name} different example values, which usually means different meanings.`,
      suggestion: `Agree on what ${ea.name} means, or rename one of them.`,
      key: [`${dirname(ea.file)}|${ea.name}`],
      inputs: JSON.stringify([ea.valueHash, eb.valueHash]),
    });
  }
  return out.slice(0, ctx.limit);
}

// ---------------------------------------------------------------------------------------------------------
// R5: edits inside another lane's active claim.

function claimConflicts(
  sets: readonly LaneChangeSet[],
  claims: readonly Claim[],
  now: string,
  ctx: Ctx,
  inScope: (claim: Claim, set: LaneChangeSet) => boolean,
): Draft[] {
  const { label } = ctx;
  const out: Draft[] = [];
  for (const claim of claims) {
    if (claim.expiresAt <= now) continue;
    const target = claimTargetText(claim.target);
    const where =
      claim.target.type === "symbol"
        ? ({ kind: "symbol", symbolId: claim.target.symbolId } as const)
        : ({ kind: "path", matcher: compileGlob(claim.target.glob) } as const);
    for (const set of sets) {
      if (set.laneId === claim.laneId || !inScope(claim, set)) continue;
      let symbols: string[] = [];
      let files: string[] = [];
      if (where.kind === "symbol") {
        const symbolId = where.symbolId;
        if (
          !laneIndex(set)
            .bySymbol.get(symbolId)
            ?.some((c) => !silenced(c, "R5"))
        )
          continue;
        symbols = [symbolId];
        files = [fileOf(symbolId)];
      } else {
        const { matcher } = where;
        files = set.files
          .filter((f) => matcher.test(f.path) || (f.oldPath !== undefined && matcher.test(f.oldPath)))
          .map((f) => f.path);
        if (files.length === 0) continue;
      }
      const owner = label(claim.laneId);
      out.push({
        rule: "R5",
        severity: claim.mode === "exclusive" ? "high" : "warn",
        confidence: 1,
        lanes: [claim.laneId, set.laneId],
        symbols,
        files: files.slice(0, ctx.listed),
        summary: `Lane ${owner} claimed ${target}${claim.mode === "exclusive" ? " exclusively" : ""} for: "${claim.intent}".`,
        detail: `Lane ${label(set.laneId)} edits ${listed(files, ctx.listed, String)}, inside that claim (expires ${claim.expiresAt}).`,
        suggestion: `Avoid ${target} while lane ${owner} works on it, or ask the user before continuing.`,
        key: [claim.id],
        inputs: JSON.stringify([files, claim.mode]),
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------

function finalize(drafts: Draft[], config: RulesConfig, now: string, previous: readonly Clash[]): Clash[] {
  const prev = new Map(previous.map((c) => [c.id, c]));
  const byId = new Map<string, Clash>();
  for (const d of drafts) {
    const override = config.rules[d.rule];
    if (override?.enabled === false) continue;
    let severity = override?.severity ?? d.severity;
    const tier2 = d.symbols.some((s) => TIER2_LANGS.has(s.slice(0, s.indexOf(":"))));
    if (tier2 && severity === "high") severity = "warn";
    if (d.confidence < config.reportThreshold) continue;
    const id = clashId(d.rule, d.lanes, d.key);
    if (byId.has(id)) continue;
    const fingerprint = hex16(d.inputs);
    const old = prev.get(id);
    const state =
      old?.state === "suppressed"
        ? "suppressed"
        : old?.state === "acknowledged" && old.fingerprint === fingerprint
          ? "acknowledged"
          : "open";
    const clash: Clash = {
      id,
      rule: d.rule,
      severity,
      confidence: d.confidence,
      lanes: d.lanes,
      symbols: d.symbols,
      files: d.files,
      summary: d.summary,
      detail: d.detail,
      suggestion: d.suggestion,
      firstSeenAt: old?.firstSeenAt ?? now,
      lastSeenAt: now,
      state,
      fingerprint,
    };
    if (d.locations) clash.locations = d.locations;
    byId.set(id, clash);
  }
  return [...byId.values()].sort(
    (x, y) =>
      SEVERITY_RANK[y.severity] - SEVERITY_RANK[x.severity] ||
      y.confidence - x.confidence ||
      Number(x.rule.slice(1)) - Number(y.rule.slice(1)) ||
      (x.id < y.id ? -1 : 1),
  );
}

/** R10 — produced by the CI combined check, not by change-set comparison. */
export function combinedFailureClash(input: {
  a: string;
  b: string;
  labelA: string;
  labelB: string;
  failure: string;
  now: string;
}): Clash {
  return {
    id: clashId("R10", [input.a, input.b], []),
    rule: "R10",
    severity: "high",
    confidence: 1,
    lanes: [input.a, input.b],
    symbols: [],
    files: [],
    summary: `${input.labelA} + ${input.labelB} fail together: ${input.failure}`,
    detail: `Each passes on its own; the combined build or tests fail. First failure: ${input.failure}`,
    suggestion: `Merge one, rebase the other onto it, and fix the failure before merging.`,
    firstSeenAt: input.now,
    lastSeenAt: input.now,
    state: "open",
  };
}
