// The clash-aware landing queue (PLAN-V3.md F2, ADR 0032): the pull requests waiting to land on a base branch, in
// the merge planner's order, and where each one is. The GitHub Action runs the queue in the customer's CI and keeps
// this state on the team service, so a cancelled workflow run picks up where it stopped; the dashboard reads it.
// Only pull request numbers, commit ids, tiers and states: no code, no names from the code.
import { z } from "zod";
import { TriageTierSchema } from "./triage.ts";

/**
 * queued → testing (head of the line: built and tested together with everything ahead of it and the base) →
 * merging (green and allowed) → landed. A failed combined run removes only the pull request that broke it.
 * waiting_approval: a policy or its tier needs a person first. A new head commit sends any live entry back to queued.
 */
export const LANDING_STATES = [
  "queued",
  "testing",
  "merging",
  "waiting_approval",
  "landed",
  "removed",
] as const;
export const LandingStateSchema = z.enum(LANDING_STATES);
export type LandingState = z.infer<typeof LandingStateSchema>;

/** Final states: a pull request that left comes back as a new entry. */
const FINAL = new Set<LandingState>(["landed", "removed"]);

const MOVES: Record<LandingState, readonly LandingState[]> = {
  queued: ["testing", "waiting_approval", "removed"],
  testing: ["merging", "queued", "removed"],
  merging: ["landed", "queued", "removed"],
  waiting_approval: ["queued", "removed"],
  landed: [],
  removed: [],
};

/** Whether the queue may move an entry from `from` to `to`. */
export function canTransition(from: LandingState, to: LandingState): boolean {
  return MOVES[from].includes(to);
}

/** Why a pull request left the queue without landing. */
export const RemovedBecauseSchema = z.enum([
  /** Built or tested together with the pull requests ahead of it, it failed (bisected to this one). */
  "failed_together",
  /** It doesn't merge cleanly onto the base plus everything ahead of it. */
  "conflicts",
  /** Someone took it out (label removed, closed, or removed on the dashboard). */
  "dequeued",
  /** Closed or merged outside the queue. */
  "closed",
  /** Its policy or tier needed an approval that was refused. */
  "rejected",
]);
export type RemovedBecause = z.infer<typeof RemovedBecauseSchema>;

export const MAX_QUEUE_ENTRIES = 100;

export const LandingEntrySchema = z
  .strictObject({
    pr: z.number().int().positive(),
    headSha: z.string().regex(/^[0-9a-f]{40}$/),
    state: LandingStateSchema,
    /** How it joined: the land label, the "land contained and coordinated automatically" setting, or the dashboard. */
    via: z.enum(["label", "auto", "dashboard"]),
    /** Its triage tier when it last joined or changed (F1); needs_human waits for approval before testing. */
    tier: TriageTierSchema.optional(),
    enqueuedAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    /** Combined runs it has been part of. */
    attempts: z.number().int().min(0).max(1000),
    removedBecause: RemovedBecauseSchema.optional(),
    /** One line for people (a failing command's first line, say); never code. */
    note: z.string().max(300).optional(),
  })
  .refine((e) => (e.state === "removed") === (e.removedBecause !== undefined), {
    message: "a removed entry says why, and only a removed entry does",
    path: ["removedBecause"],
  });
export type LandingEntry = z.infer<typeof LandingEntrySchema>;

export const LandingQueueSchema = z
  .strictObject({
    repoId: z.string().min(1).max(64),
    baseRef: z.string().min(1).max(255),
    /** Bumped on every write; a write that names an older version is refused (two workflow runs at once). */
    version: z.number().int().min(0),
    updatedAt: z.iso.datetime(),
    /** Live entries in landing order, then the latest landed and removed ones. */
    entries: z.array(LandingEntrySchema).max(MAX_QUEUE_ENTRIES),
  })
  .superRefine((q, ctx) => {
    const seen = new Set<number>();
    for (const e of q.entries) {
      if (!FINAL.has(e.state) && seen.has(e.pr))
        ctx.addIssue({ code: "custom", path: ["entries"], message: `#${e.pr} is in the queue twice` });
      if (!FINAL.has(e.state)) seen.add(e.pr);
    }
    // One combined run at a time per base branch: the head of the line.
    const busy = q.entries.filter((e) => e.state === "testing" || e.state === "merging").length;
    if (busy > 1)
      ctx.addIssue({
        code: "custom",
        path: ["entries"],
        message: "only one entry can be testing or merging",
      });
  });
export type LandingQueue = z.infer<typeof LandingQueueSchema>;
