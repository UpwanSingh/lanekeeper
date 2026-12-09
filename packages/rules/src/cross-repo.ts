// R11 — a change breaks code in other repositories of the organization (ADR 0037). Pure, like the other rules: a
// lane's (or pull request's) symbol changes, this repository's public symbols (its uploaded surface, whose `id`s map a
// base symbol to the names other repositories import), and the org's consumers of those names. The tests are R2/R3/R6's:
// a public symbol removed or renamed, a callable whose new arity or keywords no longer fit the argument counts a
// consumer passes, a type whose shape changes other than by adding optional members. Additive changes raise nothing.
// A consumer pinned to another major version of the package gets a warn at lower confidence, since the change may
// never reach it.
import {
  type Clash,
  type ClashLocation,
  type ConsumerUse,
  clashId,
  hex16,
  type LaneChangeSet,
  type ProducedPackage,
  parseSymbolId,
  type RepoConsumers,
  SEVERITY_RANK,
  type Severity,
  type SymbolChange,
} from "@lanekeeper/protocol";
import type { RulesConfig } from "./config.ts";
import { callersStillFit } from "./detect.ts";

export interface CrossRepoSurface {
  /** This repository's own public symbols: its uploaded surface's `produces`, with `id`. */
  produces: readonly ProducedPackage[];
  /** The org's other repositories that use them (same hashing as this repository's surface). */
  consumers: RepoConsumers["consumers"];
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** Paths named per consumer in a clash. */
const MAX_LOCATIONS = 3;

interface Hit {
  change: SymbolChange;
  pkg: ProducedPackage;
  name: string;
  use: ConsumerUse;
  severity: Severity;
  why: string;
  pinned: boolean;
}

/** The major version a range asks for ("^2.1.0" → 2); undefined when it can't be told ("*", ">=1", a tag). */
function rangeMajor(range: string | undefined): number | undefined {
  if (!range || /[<>|]|\s-\s/.test(range)) return undefined;
  const m = /^[\^~=v\s]*(\d+)/.exec(range.trim());
  return m ? Number(m[1]) : undefined;
}

function versionMajor(version: string | undefined): number | undefined {
  const m = version ? /^v?(\d+)/.exec(version) : null;
  return m ? Number(m[1]) : undefined;
}

/** Whether `use` breaks under `change`, and why; null when it keeps working (or the change is additive). */
function breaks(change: SymbolChange, use: ConsumerUse): { severity: Severity; why: string } | null {
  if (change.changeType === "removed") return { severity: "high", why: "is removed" };
  if (change.changeType === "renamed") return { severity: "high", why: "is renamed" };
  if (change.changeType !== "signature_changed") return null;
  const after = change.arityAfter;
  const calls = use.usage === "call" || use.usage === "new";
  if (after && calls && (change.kind === "function" || change.kind === "method" || change.kind === "class")) {
    if (use.argCounts) {
      const { min, max } = use.argCounts;
      const countBreaks = min < after.min || (after.max !== null && max > after.max);
      const accepted = after.keywords;
      const keywordBreaks = !!(use.keywords && accepted && use.keywords.some((k) => !accepted.includes(k)));
      // Python: a required parameter the fewest-positional call can't fill by position must be named by some call;
      // `keywords` is every call's names together, so a name missing from it is missing from that call too.
      const named = use.keywords ?? [];
      const unfilled = use.positional ? (after.requiredPositional ?? []).slice(use.positional.min) : [];
      const requiredBreaks = [...unfilled, ...(after.requiredKeywords ?? [])].some(
        (p) => p === "" || !named.includes(p),
      );
      if (countBreaks || keywordBreaks || requiredBreaks)
        return { severity: "high", why: "no longer accepts the arguments it's called with" };
      return null;
    }
    return callersStillFit(change) ? null : { severity: "warn", why: "has a new signature" };
  }
  // A callable passed around or referenced rather than called: the arity alone doesn't say it breaks.
  if (change.kind === "function" || change.kind === "method") return null;
  // Classes, interfaces and object types: only a change other than adding optional members.
  return change.additive ? null : { severity: "warn", why: "changes shape" };
}

const shortDate = (iso: string) => {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
};

/** R11 clashes: one per lane and consuming repository, worst first, carrying first-seen and acknowledgements. */
export function crossRepoClashes(
  sets: readonly LaneChangeSet[],
  surface: CrossRepoSurface,
  config: RulesConfig,
  opts: { now: string; previous?: readonly Clash[] },
): Clash[] {
  const override = config.rules.R11;
  if (override?.enabled === false || surface.consumers.length === 0) return [];
  // Base symbol id → the public names it's exported as.
  const publicById = new Map<string, { pkg: ProducedPackage; name: string; entry: string }[]>();
  for (const pkg of surface.produces)
    for (const s of pkg.symbols) {
      if (!s.id) continue;
      const list = publicById.get(s.id) ?? [];
      list.push({ pkg, name: s.name, entry: s.entry });
      publicById.set(s.id, list);
    }
  if (publicById.size === 0) return [];
  const prev = new Map((opts.previous ?? []).map((c) => [c.id, c]));
  const out: Clash[] = [];
  for (const set of sets) {
    for (const consumer of surface.consumers) {
      const hits: Hit[] = [];
      for (const change of set.symbolChanges) {
        if (change.suppressedRules?.some((r) => r === "*" || r === "R11")) continue;
        for (const pub of publicById.get(change.symbolId) ?? []) {
          // Every way the consumer uses the name: a call, a type annotation, an extends…
          for (const use of consumer.uses) {
            if (use.package !== pub.pkg.name || use.entry !== pub.entry || use.symbol !== pub.name) continue;
            const b = breaks(change, use);
            if (!b) continue;
            const want = rangeMajor(use.range);
            const have = versionMajor(pub.pkg.version);
            const pinned = want !== undefined && have !== undefined && want !== have;
            hits.push({
              change,
              pkg: pub.pkg,
              name: pub.name,
              use,
              severity: pinned ? "warn" : b.severity,
              why: b.why,
              pinned,
            });
          }
        }
      }
      if (hits.length === 0) continue;
      const severity: Severity =
        override?.severity ?? (hits.some((h) => h.severity === "high") ? "high" : "warn");
      const allPinned = hits.every((h) => h.pinned);
      const confidence = allPinned ? 0.6 : severity === "high" ? 0.9 : 0.75;
      if (confidence < config.reportThreshold) continue;
      const lanes: [string, string] = [set.laneId, `repo:${consumer.repoId}`];
      const symbols = [...new Set(hits.map((h) => h.change.symbolId))].sort();
      const names = [...new Set(hits.map((h) => h.name))];
      const files = [
        ...new Set(symbols.map((id) => parseSymbolId(id)?.file).filter((f): f is string => !!f)),
      ];
      const count = hits.reduce((n, h) => n + h.use.count, 0);
      const paths = [...new Set(hits.flatMap((h) => h.use.paths))].slice(0, MAX_LOCATIONS);
      const locations: ClashLocation[] = paths.map((file) => ({ laneId: lanes[1], file }));
      const id = clashId("R11", lanes, symbols);
      const fingerprint = hex16(
        JSON.stringify(
          hits.map((h) => [
            h.change.symbolId,
            h.change.changeType,
            h.use.symbol,
            h.use.usage,
            h.use.argCounts ?? null,
          ]),
        ),
      );
      const old = prev.get(id);
      const state =
        old?.state === "suppressed"
          ? "suppressed"
          : old?.state === "acknowledged" && old.fingerprint === fingerprint
            ? "acknowledged"
            : "open";
      const first = hits[0]!;
      const pins = [...new Set(hits.filter((h) => h.pinned).map((h) => h.use.range!))];
      out.push({
        id,
        rule: "R11",
        severity,
        confidence,
        lanes,
        symbols,
        files,
        summary: `Changing ${names.join(", ")} breaks ${count} ${count === 1 ? "use" : "uses"} in ${consumer.displayName}`,
        detail:
          `${first.pkg.name}'s ${first.name} ${first.why}; ${consumer.displayName} uses ${names.length === 1 ? "it" : "them"} ${count} ${count === 1 ? "time" : "times"} (${paths.join(", ")}). ` +
          `${consumer.displayName}'s imports as of ${shortDate(consumer.baseCommittedAt)}.` +
          (pins.length
            ? ` It asks for ${pins.join(", ")}, another major version than ${first.pkg.version}, so the change may not reach it yet.`
            : ""),
        suggestion: `Keep ${names.join(", ")} compatible (an optional parameter, an overload, or a deprecation first), or change ${consumer.displayName} in step before this is released.`,
        firstSeenAt: old?.firstSeenAt ?? opts.now,
        lastSeenAt: opts.now,
        state,
        fingerprint,
        locations,
      });
    }
  }
  return out.sort(
    (x, y) =>
      SEVERITY_RANK[y.severity] - SEVERITY_RANK[x.severity] ||
      y.confidence - x.confidence ||
      x.id.localeCompare(y.id),
  );
}
