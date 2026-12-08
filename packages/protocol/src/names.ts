// Rule names without zod, so the hook process can print them without loading the schema library.
export const RULE_NAMES = {
  R1: "SAME_SYMBOL",
  R2: "SIGNATURE_BREAK",
  R3: "REMOVED_DEPENDENCY",
  R4: "TEXT_OVERLAP",
  R5: "CLAIM_CONFLICT",
  R6: "TYPE_SHAPE_CHANGE",
  R7: "MIGRATION_COLLISION",
  R8: "DEPENDENCY_DIVERGENCE",
  R9: "ROUTE_OR_ENV_COLLISION",
  R10: "COMBINED_FAILURE",
  R11: "CROSS_REPO_BREAK",
} as const;

export type RuleId = keyof typeof RULE_NAMES;
