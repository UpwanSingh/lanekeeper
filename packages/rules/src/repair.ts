// Repair briefs (M17, PLAN-V3 F3, ADR 0033): for an R2/R3/R6 clash, the facts the agent of the lane that has to change
// needs, and nothing else. Pure and deterministic; the uses are the ones detection found, so the brief and the clash
// agree. Anything that wouldn't make a valid brief (a path outside the repository, a lane that isn't a lane) is left
// out, and when nothing is left there is no brief: the clash stays for a person.
import {
  type Clash,
  type LaneChangeSet,
  MAX_REPAIR_USES,
  type RepairBrief,
  RepairBriefSchema,
  type RepairUse,
  RepairUseSchema,
} from "@lanekeeper/protocol";
import { clashUses } from "./detect.ts";

/** Who a lane is, as the brief shows it: a lane on this machine, a pull request, or the base branch. */
export interface RepairParty {
  kind: "lane" | "pr" | "base";
  id: string;
  label?: string;
}

export interface RepairBriefOptions {
  /** The brief's timestamp (passed in, so the brief stays deterministic). */
  now: string;
  /** The base commit both lanes are compared on. */
  baseCommit: string;
  /** How to show a lane: its label locally, or the pull request in CI. */
  party: (laneId: string) => RepairParty;
}

/** Source text as one bounded line (a signature can span lines; the brief's fields can't). */
const oneLine = (text: string, max: number) => text.replace(/\s+/g, " ").trim().slice(0, max);

const shown = (p: RepairParty): RepairParty => ({
  kind: p.kind,
  id: oneLine(p.id, 200),
  ...(p.label ? { label: oneLine(p.label, 300) } : {}),
});

/** The repair brief for `clash`, for the lane that adds the uses it breaks; null when there is nothing to repair. */
export function repairBrief(
  clash: Clash,
  sets: readonly LaneChangeSet[],
  opts: RepairBriefOptions,
): RepairBrief | null {
  const found = clashUses(clash, sets);
  if (!found) return null;
  const uses = found.uses
    .map(
      (r): RepairUse => ({
        file: r.file,
        line: r.line,
        ...(r.usage ? { usage: r.usage } : {}),
        ...(r.argCount !== undefined ? { argCount: r.argCount } : {}),
      }),
    )
    .filter((u) => RepairUseSchema.safeParse(u).success)
    .slice(0, MAX_REPAIR_USES);
  const subject = shown(opts.party(found.user));
  if (uses.length === 0 || subject.kind === "base") return null;
  const { change } = found;
  // A new signature and arity describe a changed signature; a removed or renamed symbol has neither to show.
  const signature = change.changeType === "signature_changed";
  const brief = RepairBriefSchema.safeParse({
    version: 1,
    clashId: clash.id,
    rule: clash.rule,
    subject,
    cause: shown(opts.party(found.changer)),
    symbol: {
      id: change.symbolId,
      kind: change.kind,
      change: change.changeType,
      ...(change.renamedTo ? { renamedTo: change.renamedTo } : {}),
      ...(signature && change.signatureText ? { signature: oneLine(change.signatureText, 2000) } : {}),
      ...(signature && change.arityAfter ? { arityAfter: change.arityAfter } : {}),
    },
    uses,
    baseCommit: opts.baseCommit,
    createdAt: opts.now,
  });
  return brief.success ? brief.data : null;
}
