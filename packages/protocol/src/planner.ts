// The lane planner (M18, PLAN-V3 F4, ADR 0034): before agents start, a list of tasks becomes a plan: what each task
// is predicted to change (with the evidence for every prediction), which tasks overlap, waves of tasks that can run
// in parallel without changing the same symbol, the tasks Lanekeeper can't predict, and the claims each lane writes.
// Prediction is deterministic (mentions in the task, symbols that change together in history); a model's suggestion
// is allowed only when the user asked for the model step, and it is always labelled.
import { z } from "zod";
import { ClaimModeSchema, type ClaimTarget, ClaimTargetSchema } from "./model.ts";
import { plainText } from "./text.ts";

export const MAX_PLAN_TASKS = 50;
const MAX_FOOTPRINT = 100;

const TaskIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "a lowercase slug");

/** One task as the user wrote it: a slug, a one-line title, and its own text. */
export const TaskSchema = z.strictObject({
  id: TaskIdSchema,
  title: plainText(200).min(1),
  text: z.string().max(4000),
});
export type Task = z.infer<typeof TaskSchema>;

/** Why the planner thinks a task changes something. */
export const PlanEvidenceSchema = z.discriminatedUnion("kind", [
  /** The task's text names it. */
  z.strictObject({ kind: z.literal("mention"), quote: plainText(200).min(1) }),
  /** It changed together with something the task names, `times` times in recent history. */
  z.strictObject({
    kind: z.literal("cochange"),
    with: plainText(500).min(1),
    times: z.number().int().min(1),
  }),
  /** The user's own model suggested it (only with the model step); never checked by the engine. */
  z.strictObject({ kind: z.literal("suggested") }),
]);
export type PlanEvidence = z.infer<typeof PlanEvidenceSchema>;

const FootprintItemSchema = z.strictObject({
  target: ClaimTargetSchema,
  evidence: z.array(PlanEvidenceSchema).min(1).max(5),
});

export const PlannedTaskSchema = z.strictObject({
  id: TaskIdSchema,
  title: plainText(200).min(1),
  footprint: z.array(FootprintItemSchema).max(MAX_FOOTPRINT),
  /** The claims the task's lane writes before work starts: always part of its footprint. */
  claims: z.array(z.strictObject({ target: ClaimTargetSchema, mode: ClaimModeSchema })).max(MAX_FOOTPRINT),
});
export type PlannedTask = z.infer<typeof PlannedTaskSchema>;

export const PlanOverlapSchema = z.strictObject({
  tasks: z.tuple([TaskIdSchema, TaskIdSchema]),
  targets: z.array(ClaimTargetSchema).min(1).max(20),
  /** high: both change the same symbol, so they never share a wave; warn: the same file, and the agents are told. */
  severity: z.enum(["high", "warn"]),
  /** Rests on a model's suggestion on either side. */
  suggested: z.boolean(),
});
export type PlanOverlap = z.infer<typeof PlanOverlapSchema>;

const targetKey = (t: ClaimTarget) => (t.type === "symbol" ? `s:${t.symbolId}` : `p:${t.glob}`);
const targetText = (t: ClaimTarget) => (t.type === "symbol" ? t.symbolId : t.glob);

export const LanePlanSchema = z
  .strictObject({
    version: z.literal(1),
    baseCommit: z.string().regex(/^[0-9a-f]{7,40}$/),
    createdAt: z.iso.datetime(),
    /** The user asked for the model step (`--model`); without it no evidence may be a suggestion. */
    usedModel: z.boolean(),
    tasks: z.array(PlannedTaskSchema).min(1).max(MAX_PLAN_TASKS),
    overlaps: z.array(PlanOverlapSchema).max(MAX_PLAN_TASKS * MAX_PLAN_TASKS),
    /** Tasks in order of waves; the tasks in one wave can run in parallel. */
    waves: z.array(z.array(TaskIdSchema).min(1)).min(1),
    /** Tasks with nothing predicted: each runs last, on its own; nothing promises it's safe alongside others. */
    unknown: z.array(TaskIdSchema),
  })
  .superRefine((p, ctx) => {
    const issue = (message: string, path: (string | number)[]) =>
      ctx.addIssue({ code: "custom", message, path });
    const ids = p.tasks.map((t) => t.id);
    const known = new Set(ids);
    if (known.size !== ids.length) issue("task ids are unique", ["tasks"]);
    const placed = p.waves.flat();
    if (
      placed.length !== known.size ||
      new Set(placed).size !== placed.length ||
      placed.some((id) => !known.has(id))
    )
      issue("every task is in exactly one wave", ["waves"]);
    const waveOf = new Map(p.waves.flatMap((w, i) => w.map((id) => [id, i] as const)));
    p.overlaps.forEach((o, i) => {
      if (!o.tasks.every((id) => known.has(id))) issue("overlaps name tasks in the plan", ["overlaps", i]);
      if (o.severity === "high" && waveOf.get(o.tasks[0]) === waveOf.get(o.tasks[1]))
        issue("tasks that change the same symbol aren't in the same wave", ["overlaps", i]);
    });
    const unknown = new Set(p.unknown);
    if (unknown.size !== p.unknown.length || p.unknown.some((id) => !known.has(id)))
      issue("unknown names tasks in the plan, once each", ["unknown"]);
    // A task that can't be predicted runs after every predicted one, in a wave of its own.
    const firstUnknown = p.waves.findIndex((w) => w.some((id) => unknown.has(id)));
    if (
      firstUnknown >= 0 &&
      p.waves.slice(firstUnknown).some((w) => w.length !== 1 || !unknown.has(w[0] ?? ""))
    )
      issue("unknown tasks run last, each in a wave of its own", ["waves"]);
    p.tasks.forEach((t, i) => {
      if ((t.footprint.length === 0) !== unknown.has(t.id))
        issue("a task is unknown exactly when its footprint is empty", ["tasks", i, "footprint"]);
      const predicted = new Set(t.footprint.map((f) => targetKey(f.target)));
      if (t.claims.some((c) => !predicted.has(targetKey(c.target))))
        issue("a lane claims only what its task is predicted to change", ["tasks", i, "claims"]);
      if (!p.usedModel && t.footprint.some((f) => f.evidence.some((e) => e.kind === "suggested")))
        issue("a suggestion needs the model step", ["tasks", i, "footprint"]);
    });
  });
export type LanePlan = z.infer<typeof LanePlanSchema>;

/**
 * The plan as text for people and agents (`lk plan`, the MCP tool): the waves, why a task waits, which tasks share a
 * file, what can't be predicted, the model's labelled suggestions, and the claims. The same plan gives the same text.
 */
export function lanePlanText(p: LanePlan): string {
  const lines = p.waves.map((w, i) => `Wave ${i + 1}${w.length > 1 ? ", in parallel" : ""}: ${w.join(", ")}`);
  const waveOf = new Map(p.waves.flatMap((w, i) => w.map((id) => [id, i] as const)));
  for (const o of p.overlaps) {
    const on = o.targets.map(targetText).join(", ");
    const [a, b] = o.tasks;
    if (o.severity === "high") {
      const [first, later] = (waveOf.get(a) ?? 0) <= (waveOf.get(b) ?? 0) ? [a, b] : [b, a];
      lines.push(
        `${later} waits for ${first}: both change ${on}${o.suggested ? " (from a suggestion)" : ""}`,
      );
    } else
      lines.push(
        `${a} and ${b} both change ${on}; their agents are told${o.suggested ? " (from a suggestion)" : ""}`,
      );
  }
  for (const id of p.unknown)
    lines.push(`${id}: Lanekeeper can't tell what it will change, so it runs last, on its own`);
  for (const t of p.tasks)
    for (const f of t.footprint)
      if (f.evidence.some((e) => e.kind === "suggested"))
        lines.push(`${t.id} may change ${targetText(f.target)} (suggested by your model, not checked)`);
  for (const t of p.tasks)
    for (const c of t.claims) lines.push(`${t.id} claims ${targetText(c.target)} (${c.mode})`);
  return lines.join("\n");
}
