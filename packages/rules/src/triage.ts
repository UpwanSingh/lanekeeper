// Blast-radius triage (PLAN-V3.md F1, ADR 0031): what a lane or pull request changes that others can feel, and how
// much human attention it needs. Deterministic and pure, like the rules: the same change sets, uses and clashes give
// the same report. Precision first: a change is only "contained" when every file it touches was fully analyzed and
// nothing in it reaches other code, because a wrong "contained" could land without review.
import {
  type Clash,
  type LaneChangeSet,
  MAX_TRIAGE_API_CHANGES,
  MAX_TRIAGE_REASONS,
  MAX_TRIAGE_USERS_PER_CHANGE,
  parseSymbolId,
  type SpecialChange,
  type SymbolChange,
  TRIAGE_REASON_TIER,
  type TriageApiChange,
  type TriageReason,
  type TriageReport,
  type TriageUserRef,
  tierOfReasons,
} from "@lanekeeper/protocol";
import { callersStillFit } from "./detect.ts";

export interface TriageInput {
  subject: TriageReport["subject"];
  /** The subject's change set. */
  lane: LaneChangeSet;
  /** The other open lanes or pull requests: uses of the subject's API there count as uses elsewhere. */
  others: readonly LaneChangeSet[];
  /** Clashes the subject is part of (from detectClashes). */
  clashes: readonly Clash[];
  /** Known uses of a symbol on the base branch, from the caller's code index; none when it has no index. */
  baseUses?: (symbolId: string) => readonly { file: string; line: number }[];
  /** Files the caller couldn't fully analyze (skipped as too large, say), on top of the ones triage can tell itself. */
  shallow?: (file: string) => boolean;
  /**
   * Whether a path holds a database migration (the caller's analysis knows the layouts: SQL migration folders,
   * Django, Alembic, Rails). Any change to one, not only a new one, needs a human.
   */
  migration?: (file: string) => boolean;
  /** Policy tags on paths the subject touches that require review ("auth", "payments", …). */
  policyTags?: readonly string[];
  /** The report's timestamp; passed in so the result stays deterministic. */
  now: string;
}

/** Languages the change model analyzes in depth (symbols, signatures, uses); others are by name only. */
const DEEP = /\.(?:[cm]?[jt]sx?|py)$/i;
/** Prose and licences: changing them can't break a build or another lane. Deleting them still counts as shallow. */
const PROSE =
  /(?:\.(?:md|mdx|markdown|txt|rst|adoc)|(?:^|\/)(?:LICENSE|LICENCE|NOTICE|AUTHORS|CHANGELOG)[^/]*)$/i;

const CALLABLES = new Set<SymbolChange["kind"]>(["function", "method"]);

/**
 * Symbol changes that can break code using the symbol. A callable's signature change that every old call still fits
 * (a new parameter with a default, a renamed positional parameter in JS/TS) and an additive shape change don't.
 */
function breaks(c: SymbolChange): boolean {
  if (!c.exported) return false;
  switch (c.changeType) {
    case "removed":
    case "renamed":
    case "moved":
      return true;
    case "signature_changed":
      return CALLABLES.has(c.kind) ? !callersStillFit(c) : c.additive !== true;
    default:
      return false;
  }
}

/** A symbol's own name: after the `#`, and after the last `.` of a member path. */
const shortName = (symbolId: string) => {
  const local = symbolId.slice(symbolId.lastIndexOf("#") + 1);
  return local.slice(local.lastIndexOf(".") + 1);
};

/** Uses of `symbolId` a change set adds: resolved to it, or matched by its name with good confidence. */
function usesIn(set: LaneChangeSet, symbolId: string) {
  const name = shortName(symbolId);
  return set.referencesAdded.filter(
    (r) =>
      r.resolved === symbolId || (r.resolved === undefined && r.confidence >= 0.8 && r.targetName === name),
  );
}

const RANK = { contained: 0, coordinated: 1, needs_human: 2 } as const;

const SPECIAL_REASON: Record<SpecialChange["kind"], TriageReason["code"]> = {
  migration: "special_change_migration",
  dependency: "special_change_dependency",
  lockfile: "special_change_lockfile",
  route: "special_change_route",
  env: "special_change_env",
};

export function triage(input: TriageInput): TriageReport {
  const { lane } = input;
  // Base line ranges the change rewrites, per file (old paths of renames included): a use on main inside one may
  // have been updated with the change; a use anywhere else in the file is still the old call.
  const edited = new Map<string, [number, number][]>();
  for (const f of lane.files) {
    const ranges: [number, number][] =
      f.status === "D"
        ? [[1, Number.POSITIVE_INFINITY]]
        : f.hunks.map((h) => [h.oldStart, h.oldStart + Math.max(h.oldLines, 1) - 1]);
    for (const path of f.oldPath ? [f.path, f.oldPath] : [f.path]) edited.set(path, ranges);
  }
  const rewritten = (u: { file: string; line: number }) =>
    (edited.get(u.file) ?? []).some(([from, to]) => u.line >= from && u.line <= to);
  const reasons: TriageReason[] = [];

  // Exported API that changed in a way that can break its users, with who uses it outside this change.
  const apiChanges: TriageApiChange[] = [];
  for (const c of lane.symbolChanges) {
    if (!breaks(c)) continue;
    const file = parseSymbolId(c.symbolId)?.file ?? "";
    // A use on main on a line this change rewrites may have been updated with it; any other use can't have been.
    const base: TriageUserRef[] = (input.baseUses?.(c.symbolId) ?? [])
      .filter((u) => !rewritten(u))
      .map((u) => ({ where: "base", file: u.file, line: u.line }));
    const lanes: TriageUserRef[] = input.others.flatMap((o) =>
      usesIn(o, c.symbolId).map((r) => ({ where: "lane", laneId: o.laneId, file: r.file, line: r.line })),
    );
    const elsewhere = [...base, ...lanes];
    const updatedHere = usesIn(lane, c.symbolId).length;
    apiChanges.push({
      symbolId: c.symbolId,
      kind: c.kind,
      changeType: c.changeType,
      file,
      usersUpdatedHere: updatedHere,
      usersElsewhere: elsewhere.slice(0, MAX_TRIAGE_USERS_PER_CHANGE),
      usersElsewhereTotal: elsewhere.length,
    });
    reasons.push({
      code:
        elsewhere.length > 0
          ? "breaking_api_change_with_users_elsewhere"
          : updatedHere > 0
            ? "api_change_users_updated"
            : "api_change_unused_elsewhere",
      symbolId: c.symbolId,
    });
  }

  for (const s of lane.special) reasons.push({ code: SPECIAL_REASON[s.kind], detail: s.file.slice(0, 300) });
  // Edits to or removals of existing migrations: R7 only looks at new ones, but changing applied history needs a human.
  const newMigrations = new Set(lane.special.filter((s) => s.kind === "migration").map((s) => s.file));
  for (const f of lane.files)
    if (!newMigrations.has(f.path) && input.migration?.(f.path))
      reasons.push({ code: "special_change_migration", detail: f.path.slice(0, 300) });

  const high = input.clashes.filter((c) => c.severity === "high").length;
  const warn = input.clashes.filter((c) => c.severity === "warn").length;
  if (high > 0)
    reasons.push({ code: "high_clash", detail: `${high} high-severity clash${high === 1 ? "" : "es"}` });
  if (warn > 0) reasons.push({ code: "warn_clash", detail: `${warn} warning${warn === 1 ? "" : "s"}` });

  for (const tag of input.policyTags ?? [])
    reasons.push({ code: "policy_requires_review", detail: tag.slice(0, 300) });

  // Files the engine couldn't see into: by-name languages, config and data read at run time, deleted assets, and
  // whatever the caller skipped. A special change (manifest, migration, lockfile) is modelled by its own reason.
  const modelled = new Set([
    ...lane.special.map((s) => s.file),
    ...lane.files.filter((f) => input.migration?.(f.path)).map((f) => f.path),
  ]);
  const shallow = lane.files
    .filter((f) => {
      if (modelled.has(f.path)) return false;
      if (input.shallow?.(f.path)) return true;
      if (f.status !== "D" && PROSE.test(f.path)) return false;
      // A deleted source file in a deep language shows up as removed symbols above.
      return !DEEP.test(f.path);
    })
    .map((f) => f.path)
    .sort();
  // Keep within the schema's bound, with the rest summed up in one last reason.
  const room = Math.max(1, MAX_TRIAGE_REASONS - reasons.length - 1);
  for (const path of shallow.slice(0, room))
    reasons.push({ code: "analysis_shallow", detail: path.slice(0, 300) });
  if (shallow.length > room)
    reasons.push({ code: "analysis_shallow", detail: `and ${shallow.length - room} more files` });

  if (reasons.length === 0) reasons.push({ code: "no_api_change" });
  // Over the bound, the most cautious reasons are the ones kept, so trimming can never lower the tier.
  const bounded =
    reasons.length <= MAX_TRIAGE_REASONS
      ? reasons
      : reasons
          .map((r, i) => ({ r, i, rank: RANK[TRIAGE_REASON_TIER[r.code]] }))
          .sort((x, y) => y.rank - x.rank || x.i - y.i)
          .slice(0, MAX_TRIAGE_REASONS)
          .map((x) => x.r);
  return {
    subject: input.subject,
    baseCommit: lane.baseCommit,
    computedAt: input.now,
    tier: tierOfReasons(bounded),
    reasons: bounded,
    apiChanges: apiChanges.slice(0, MAX_TRIAGE_API_CHANGES),
    special: lane.special.slice(0, MAX_TRIAGE_API_CHANGES),
    clashes: { high, warn },
    policyTags: [...(input.policyTags ?? [])].slice(0, 50),
  };
}
