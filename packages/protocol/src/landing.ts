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

/** Each removal reason as a sentence without a full stop; a failure's details may follow. */
export const LANDING_REMOVED_TEXT: Record<RemovedBecause, string> = {
  failed_together: "Failed when built together with the pull requests ahead of it",
  conflicts: "Doesn't merge onto the base and the pull requests ahead of it",
  dequeued: "Taken out of the queue",
  closed: "Closed or merged outside the queue",
  rejected: "Can't land through the queue: it comes from a fork, or its approval was refused",
};

export const MAX_QUEUE_ENTRIES = 100;

/**
 * Why a combined run failed, in Lanekeeper's own words: the step, its exit code and the pull requests it ran with.
 * Never the command's output, which can contain code; that stays in the pull request comment on GitHub.
 */
export const LandingFailureSchema = z.strictObject({
  step: z.enum(["build", "test", "merge"]),
  exitCode: z.number().int().min(-1).max(255).optional(),
  /** The other pull requests in the combined run. */
  with: z.array(z.number().int().positive()).max(MAX_QUEUE_ENTRIES),
});
export type LandingFailure = z.infer<typeof LandingFailureSchema>;

const FAILED_STEP: Record<LandingFailure["step"], string> = {
  build: "build failed",
  test: "tests failed",
  merge: "didn't merge cleanly onto the base branch",
};

/** A failure in Lanekeeper's own words, e.g. "build failed with #3 ahead of it (exit 1)"; never any output. */
export function landingFailureText(f: LandingFailure): string {
  const ahead = f.with.length
    ? ` with ${f.with.map((n) => `#${n}`).join(", ")} ahead of it`
    : f.step === "merge"
      ? ""
      : " on the base branch as it is now";
  return `${FAILED_STEP[f.step]}${ahead}${f.exitCode !== undefined ? ` (exit ${f.exitCode})` : ""}`;
}

/** A GitHub login, as GitHub allows them. */
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
/** The workflow run of a testing or failed entry, on GitHub only. */
const RUN_URL = /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/actions\/runs\/\d+$/;
/** States in which a pull request is past the point a person must have agreed to. */
const PAST_APPROVAL = new Set<LandingState>(["testing", "merging", "landed"]);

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
    /** Set when it failed together with others or didn't merge (removed for failed_together or conflicts). */
    failure: LandingFailureSchema.optional(),
    /** Who approved it, for a pull request that needs a human (a GitHub login, from a review or the dashboard). */
    approvedBy: z.string().regex(GITHUB_LOGIN).optional(),
    /** The workflow run that tested it or found it failing. */
    runUrl: z.string().regex(RUN_URL).optional(),
    /** Pull requests the merge planner puts before it (an API change it uses, an earlier migration). */
    after: z.array(z.number().int().positive()).max(MAX_QUEUE_ENTRIES).optional(),
  })
  .superRefine((e, ctx) => {
    if ((e.state === "removed") !== (e.removedBecause !== undefined))
      ctx.addIssue({
        code: "custom",
        path: ["removedBecause"],
        message: "a removed entry says why, and only a removed entry does",
      });
    const failed = e.removedBecause === "failed_together" || e.removedBecause === "conflicts";
    if (failed !== (e.failure !== undefined))
      ctx.addIssue({
        code: "custom",
        path: ["failure"],
        message: "a pull request removed for a failed run says what failed, and only then",
      });
    // The safety rule: what needs a person (or wasn't triaged at all) never runs, merges or lands without one.
    if (PAST_APPROVAL.has(e.state) && (e.tier === undefined || e.tier === "needs_human") && !e.approvedBy)
      ctx.addIssue({
        code: "custom",
        path: ["approvedBy"],
        message: "a pull request that needs a human, or has no triage, needs an approval before it runs",
      });
    // Automatic landing admits only what triage found contained or coordinated.
    if (e.via === "auto" && e.tier !== "contained" && e.tier !== "coordinated")
      ctx.addIssue({
        code: "custom",
        path: ["via"],
        message: "only contained or coordinated pull requests join automatically",
      });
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

/** A pull request that left the queue, for the dashboard's Landing view and the weekly report. */
export const LandingEventSchema = z.strictObject({
  pr: z.number().int().positive(),
  headSha: z.string().regex(/^[0-9a-f]{40}$/),
  state: z.enum(["landed", "removed"]),
  at: z.iso.datetime(),
  removedBecause: RemovedBecauseSchema.optional(),
  attempts: z.number().int().min(0).max(1000),
});
export type LandingEvent = z.infer<typeof LandingEventSchema>;
