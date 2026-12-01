// Blast-radius triage of a lane or pull request (PLAN-V3.md F1, ADR 0031): what it changes that others can feel,
// and how much human attention it needs. Computed deterministically by @lanekeeper/rules; rendered by the Action,
// the dashboard, the CLI and MCP; posted from CI to the team service, so the schema is strict and bounded.
import { z } from "zod";
import { ChangeTypeSchema, SpecialChangeSchema, SymbolKindSchema } from "./model.ts";

export const TriageTierSchema = z.enum(["contained", "coordinated", "needs_human"]);
export type TriageTier = z.infer<typeof TriageTierSchema>;

/** Why a change got its tier. Each code has a fixed minimum tier; a report's tier is the most cautious of them. */
export const TRIAGE_REASON_TIER = {
  no_api_change: "contained",
  api_change_users_updated: "coordinated",
  api_change_unused_elsewhere: "coordinated",
  special_change_dependency: "coordinated",
  special_change_lockfile: "coordinated",
  special_change_route: "coordinated",
  special_change_env: "coordinated",
  warn_clash: "coordinated",
  /** A changed file the engine can't fully see (Tier-2 language, unparsed source, runtime config, deleted asset). */
  analysis_shallow: "coordinated",
  breaking_api_change_with_users_elsewhere: "needs_human",
  special_change_migration: "needs_human",
  high_clash: "needs_human",
  policy_requires_review: "needs_human",
} as const satisfies Record<string, TriageTier>;

export type TriageReasonCode = keyof typeof TRIAGE_REASON_TIER;
const REASON_CODES = Object.keys(TRIAGE_REASON_TIER) as [TriageReasonCode, ...TriageReasonCode[]];
const TIER_RANK: Record<TriageTier, number> = { contained: 0, coordinated: 1, needs_human: 2 };

export const MAX_TRIAGE_API_CHANGES = 200;
export const MAX_TRIAGE_USERS_PER_CHANGE = 50;
export const MAX_TRIAGE_REASONS = 100;

export const TriageReasonSchema = z.strictObject({
  code: z.enum(REASON_CODES),
  /** The symbol the reason is about, when there is one. */
  symbolId: z.string().max(500).optional(),
  detail: z.string().max(300).optional(),
});
export type TriageReason = z.infer<typeof TriageReasonSchema>;

/** A known use of a changed symbol outside this change: on the base branch or in another open lane/PR. */
export const TriageUserRefSchema = z
  .strictObject({
    where: z.enum(["base", "lane"]),
    laneId: z.string().max(200).optional(),
    file: z.string().max(1000),
    line: z.number().int().min(1),
  })
  .refine((u) => u.where === "base" || u.laneId !== undefined, {
    message: "a use in another lane names that lane",
  });
export type TriageUserRef = z.infer<typeof TriageUserRefSchema>;

/** An exported symbol whose change others can feel, with who uses it. */
export const TriageApiChangeSchema = z
  .strictObject({
    symbolId: z.string().max(500),
    kind: SymbolKindSchema,
    changeType: ChangeTypeSchema,
    file: z.string().max(1000),
    /** Uses updated in this same change. */
    usersUpdatedHere: z.number().int().min(0),
    /** Uses elsewhere, capped; the total counts all of them. */
    usersElsewhere: z.array(TriageUserRefSchema).max(MAX_TRIAGE_USERS_PER_CHANGE),
    usersElsewhereTotal: z.number().int().min(0),
  })
  .refine((c) => c.usersElsewhereTotal >= c.usersElsewhere.length, {
    message: "usersElsewhereTotal counts at least the listed uses",
  });
export type TriageApiChange = z.infer<typeof TriageApiChangeSchema>;

/** The most cautious tier among the reasons. */
export function tierOfReasons(reasons: readonly Pick<TriageReason, "code">[]): TriageTier {
  let tier: TriageTier = "contained";
  for (const r of reasons) {
    const t = TRIAGE_REASON_TIER[r.code];
    if (TIER_RANK[t] > TIER_RANK[tier]) tier = t;
  }
  return tier;
}

export const TriageReportSchema = z
  .strictObject({
    subject: z.strictObject({ kind: z.enum(["lane", "pr"]), id: z.string().min(1).max(200) }),
    baseCommit: z.string().max(64),
    computedAt: z.iso.datetime(),
    tier: TriageTierSchema,
    reasons: z.array(TriageReasonSchema).min(1).max(MAX_TRIAGE_REASONS),
    apiChanges: z.array(TriageApiChangeSchema).max(MAX_TRIAGE_API_CHANGES),
    special: z.array(SpecialChangeSchema).max(MAX_TRIAGE_API_CHANGES),
    clashes: z.strictObject({ high: z.number().int().min(0), warn: z.number().int().min(0) }),
    /** Policy tags on the paths it touches (e.g. "auth", "payments"); from org/repo policies. */
    policyTags: z.array(z.string().max(100)).max(50),
  })
  .superRefine((r, ctx) => {
    // A report can never be less cautious than its own reasons: a wrong "contained" could land unreviewed.
    if (r.tier !== tierOfReasons(r.reasons))
      ctx.addIssue({ code: "custom", path: ["tier"], message: `tier must be ${tierOfReasons(r.reasons)}` });
    if (r.clashes.high > 0 && !r.reasons.some((x) => x.code === "high_clash"))
      ctx.addIssue({ code: "custom", path: ["reasons"], message: "high clashes need the high_clash reason" });
  });
export type TriageReport = z.infer<typeof TriageReportSchema>;

/** How each tier reads to people (Action comment, dashboard, CLI). */
export const TRIAGE_TIER_TEXT: Record<TriageTier, string> = {
  contained: "contained",
  coordinated: "coordinated",
  needs_human: "needs a human",
};
export const TRIAGE_TIER_MEANS: Record<TriageTier, string> = {
  contained: "Safe to land on green CI.",
  coordinated: "It changes things other code can feel; a quick look is enough.",
  needs_human: "Review this one before it lands.",
};
/** Each reason as a sentence; a symbol or detail may follow after a colon. */
export const TRIAGE_REASON_TEXT: Record<TriageReasonCode, string> = {
  no_api_change: "No API that other code uses changes.",
  api_change_users_updated: "Changes an API; every known use is updated in the same change",
  api_change_unused_elsewhere: "Changes an API that nothing else uses yet",
  special_change_dependency: "Changes a dependency.",
  special_change_lockfile: "Changes a lockfile.",
  special_change_route: "Adds or changes an HTTP route.",
  special_change_env: "Adds or changes an environment variable.",
  warn_clash: "Has warn-level clashes with other lanes or pull requests.",
  analysis_shallow: "Includes files Lanekeeper can't fully analyze",
  breaking_api_change_with_users_elsewhere: "Breaks an API that other code still uses",
  special_change_migration: "Adds or edits a database migration.",
  high_clash: "Has a high-severity clash with another lane or pull request.",
  policy_requires_review: "Touches paths your policy marks for review.",
};
