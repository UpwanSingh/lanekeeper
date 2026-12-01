// The lane planner's gate (M18, PLAN-V3 F4): each realistic scenario's two lanes as tasks (bench/plan-tasks.yml,
// written before the planner ran on them), planned against the base, then scored against what the lanes actually
// change. A predicted symbol is a hit only when that symbol changed; a predicted path, when that file changed. Two
// lanes really overlap when they share a changed file or symbol, or the scenario labels a clash between them (ADR
// 0034: task B using what task A changes is what the planner must sequence); `strict` leaves the labels out.
import { readFileSync } from "node:fs";
import type { Engine } from "@lanekeeper/daemon";
import { planLanes } from "@lanekeeper/planner";
import type { ClaimTarget, LaneChangeSet, LanePlan } from "@lanekeeper/protocol";
import { claimTargetsOverlap } from "@lanekeeper/rules";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

export const PlanTasksSchema = z.record(
  z.string(),
  z.strictObject({ a: z.string().min(1).max(4000), b: z.string().min(1).max(4000) }),
);
export type PlanTasks = z.infer<typeof PlanTasksSchema>;

export function loadPlanTasks(file: string): PlanTasks {
  return PlanTasksSchema.parse(parseYaml(readFileSync(file, "utf8")));
}

export interface PlanScore {
  /** Targets the plan predicted for both tasks, and how many of them the lanes really changed. */
  predicted: number;
  hits: number;
  /** Tasks the planner couldn't predict. */
  unknown: number;
  overlap: { predicted: boolean; actual: boolean; strict: boolean };
}

const sameKind = (a: ClaimTarget, b: ClaimTarget) => a.type === b.type && claimTargetsOverlap(a, b);

/**
 * Scores a two-task plan (tasks "a" and "b") against each lane's changed symbols and files, and whether the scenario
 * labels a clash between the lanes (written by hand, independently of the planner).
 */
export function scorePlan(
  plan: LanePlan,
  actual: Record<"a" | "b", ClaimTarget[]>,
  labelledClash = false,
): PlanScore {
  let predicted = 0;
  let hits = 0;
  for (const t of plan.tasks) {
    const changed = actual[t.id as "a" | "b"] ?? [];
    for (const f of t.footprint) {
      predicted++;
      if (changed.some((c) => sameKind(f.target, c))) hits++;
    }
  }
  const strict = actual.a.some((x) => actual.b.some((y) => sameKind(x, y)));
  return {
    predicted,
    hits,
    unknown: plan.unknown.length,
    overlap: { predicted: plan.overlaps.length > 0, actual: strict || labelledClash, strict },
  };
}

/** What a lane changed, as claim targets: its changed symbols, and its files (renames under both names). */
export function changedTargets(set: Readonly<LaneChangeSet> | null): ClaimTarget[] {
  if (!set) return [];
  return [
    ...set.symbolChanges.map((c): ClaimTarget => ({ type: "symbol", symbolId: c.symbolId })),
    ...set.files.flatMap((f): ClaimTarget[] => [
      { type: "path", glob: f.path },
      ...(f.oldPath ? [{ type: "path" as const, glob: f.oldPath }] : []),
    ]),
  ];
}

/** Plans the scenario's two tasks against the base repository (the main worktree is a lane) and scores the plan. */
export async function runPlan(
  engine: Engine,
  baseDir: string,
  tasks: { a: string; b: string },
  lanes: Record<"a" | "b", string>,
  labelledClash: boolean,
): Promise<PlanScore> {
  const plan = await planLanes(
    [
      { id: "a", title: tasks.a.slice(0, 200), text: tasks.a },
      { id: "b", title: tasks.b.slice(0, 200), text: tasks.b },
    ],
    {
      symbols: async (q) => engine.symbols({ cwd: baseDir, ...q }),
      coChanges: (paths) => engine.coChanges({ cwd: baseDir, paths }),
    },
  );
  const actual = (dir: string) => changedTargets(engine.changeSetOf(engine.laneFor(dir)?.id ?? ""));
  return scorePlan(plan, { a: actual(lanes.a), b: actual(lanes.b) }, labelledClash);
}
