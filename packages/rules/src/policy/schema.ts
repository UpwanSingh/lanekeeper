// `.lanekeeper/policy.yml` (PLAN.md §23): repo rules (and, later, org rules pushed from the cloud) that
// constrain where and how agents may edit. Pure schema; the evaluator is in evaluate.ts.
import { AgentKindSchema, GlobSchema } from "@lanekeeper/protocol";
import { z } from "zod";

const Glob = GlobSchema;
const AgentKindOrAny = z.union([AgentKindSchema, z.literal("*")]);

export const PolicyRuleSchema = z
  .strictObject({
    id: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase id like protect-migrations"),
    match: z.strictObject({ paths: z.array(Glob).optional(), symbols: z.array(Glob).optional() }).optional(),
    agents: z.strictObject({ kinds: z.array(AgentKindOrAny).min(1) }).optional(),
    require: z.strictObject({ claim: z.enum(["soft", "exclusive"]) }).optional(),
    limit: z.strictObject({ concurrentLanes: z.number().int().positive() }).optional(),
    effect: z.enum(["deny", "warn"]).optional(),
    message: z.string().max(500).optional(),
    /**
     * Spending caps in USD (Enterprise budgets that act): per agent session, per lane per day, per agent kind per day.
     * Going over warns the agent through its hook (or blocks its edits with `effect: deny`). Paths don't apply.
     */
    budget: z
      .strictObject({
        session: z.number().positive().max(1_000_000).optional(),
        laneDay: z.number().positive().max(1_000_000).optional(),
        agentDay: z.number().positive().max(1_000_000).optional(),
      })
      .refine((b) => b.session !== undefined || b.laneDay !== undefined || b.agentDay !== undefined, {
        message: "a budget names a cap: session, laneDay or agentDay",
      })
      .optional(),
    ci: z
      .strictObject({
        requireCombinedCheck: z.boolean().optional(),
        /** A person must approve a change this rule matches before the landing queue merges it (triage: needs_human). */
        requireApproval: z.boolean().optional(),
      })
      .optional(),
  })
  // A rule has to constrain something; an all-optional rule is almost certainly a mistake.
  .refine((r) => r.effect || r.require || r.limit || r.ci || r.budget, {
    message: "a rule needs an effect, require, limit, ci or budget clause",
  });

export type PolicyRule = z.infer<typeof PolicyRuleSchema>;

export const PolicySchema = z.strictObject({
  version: z.literal(1).default(1),
  rules: z.array(PolicyRuleSchema).max(500).default([]),
  owners: z.strictObject({ from: z.literal("CODEOWNERS") }).optional(),
});

export type Policy = z.infer<typeof PolicySchema>;

export const EMPTY_POLICY: Policy = { version: 1, rules: [] };

/**
 * The policy in force: the organization's rules (from the team service) first, then the repository's. A repository
 * rule with the same id as an org rule is dropped, so an org rule can't be weakened from a repository.
 */
export function mergePolicies(org: Policy | null, repo: Policy): Policy {
  if (!org || org.rules.length === 0) return repo;
  const orgIds = new Set(org.rules.map((r) => r.id));
  return {
    version: 1,
    rules: [...org.rules, ...repo.rules.filter((r) => !orgIds.has(r.id))],
    ...(repo.owners ? { owners: repo.owners } : {}),
  };
}
