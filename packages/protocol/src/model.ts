import { z } from "zod";

// ---------- scalars ----------

export const RepoIdSchema = z.string().min(1);
export const LaneIdSchema = z.string().min(1);
export const SymbolIdSchema = z.string().min(1);
export const IsoDateSchema = z.string().min(1);

export const AGENT_KINDS = ["claude-code", "cursor", "codex", "copilot", "devin", "human", "other"] as const;
export const AgentKindSchema = z.enum(AGENT_KINDS);
export type AgentKind = z.infer<typeof AgentKindSchema>;

export const SYMBOL_KINDS = [
  "function",
  "method",
  "class",
  "interface",
  "type",
  "enum",
  "variable",
  "constant",
  "module",
  "route",
  "migration",
  "dependency",
  "env",
] as const;
export const SymbolKindSchema = z.enum(SYMBOL_KINDS);
export type SymbolKind = z.infer<typeof SymbolKindSchema>;

export const CHANGE_TYPES = [
  "added",
  "removed",
  "body_changed",
  "signature_changed",
  "renamed",
  "moved",
] as const;
export const ChangeTypeSchema = z.enum(CHANGE_TYPES);
export type ChangeType = z.infer<typeof ChangeTypeSchema>;

export const SEVERITIES = ["info", "warn", "high"] as const;
export const SeveritySchema = z.enum(SEVERITIES);
export type Severity = z.infer<typeof SeveritySchema>;

export const RULE_IDS = ["R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8", "R9", "R10"] as const;
export const RuleIdSchema = z.enum(RULE_IDS);
export type RuleId = z.infer<typeof RuleIdSchema>;

export const RULE_NAMES: Record<RuleId, string> = {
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
};

export const LANE_STATUSES = ["active", "idle", "stale", "merged"] as const;
export const LaneStatusSchema = z.enum(LANE_STATUSES);
export type LaneStatus = z.infer<typeof LaneStatusSchema>;

// ---------- lanes & sessions ----------

export const AgentSessionSchema = z.object({
  sessionId: z.string().min(1),
  kind: AgentKindSchema,
  laneId: LaneIdSchema,
  startedAt: IsoDateSchema,
  lastSeenAt: IsoDateSchema,
  intent: z.string().max(200).optional(),
});
export type AgentSession = z.infer<typeof AgentSessionSchema>;

export const LaneOwnerSchema = z.object({
  githubLogin: z.string().optional(),
  name: z.string().optional(),
});
export type LaneOwner = z.infer<typeof LaneOwnerSchema>;

export const LaneSchema = z.object({
  id: LaneIdSchema,
  repoId: RepoIdSchema,
  worktreePath: z.string(),
  laneLabel: z.string(),
  branch: z.string().nullable(),
  baseRef: z.string(),
  baseCommit: z.string(),
  headCommit: z.string().nullable(),
  machineId: z.string(),
  owner: LaneOwnerSchema,
  agents: z.array(AgentSessionSchema),
  lastActivityAt: IsoDateSchema,
  status: LaneStatusSchema,
});
export type Lane = z.infer<typeof LaneSchema>;

// ---------- symbols ----------

export const RangeSchema = z
  .object({ startLine: z.number().int().nonnegative(), endLine: z.number().int().nonnegative() })
  .refine((r) => r.endLine >= r.startLine, { message: "endLine must be >= startLine" });
export type Range = z.infer<typeof RangeSchema>;

export const SymbolDefSchema = z.object({
  id: SymbolIdSchema,
  kind: SymbolKindSchema,
  name: z.string(),
  qualifiedName: z.string(),
  file: z.string(),
  range: RangeSchema,
  exported: z.boolean(),
  signatureHash: z.string(),
  bodyHash: z.string(),
  /** Local only; never synced in hashed mode. */
  signatureText: z.string().optional(),
});
export type SymbolDef = z.infer<typeof SymbolDefSchema>;

export const SymbolHashesSchema = z.object({ signatureHash: z.string(), bodyHash: z.string() });
export type SymbolHashes = z.infer<typeof SymbolHashesSchema>;

export const SymbolChangeSchema = z.object({
  laneId: LaneIdSchema,
  symbolId: SymbolIdSchema,
  kind: SymbolKindSchema,
  changeType: ChangeTypeSchema,
  renamedTo: SymbolIdSchema.optional(),
  exported: z.boolean(),
  before: SymbolHashesSchema.optional(),
  after: SymbolHashesSchema.optional(),
});
export type SymbolChange = z.infer<typeof SymbolChangeSchema>;

export const ConfidenceSchema = z.number().min(0).max(1);

export const ReferenceAddedSchema = z.object({
  laneId: LaneIdSchema,
  fromSymbolId: SymbolIdSchema.nullable(),
  file: z.string(),
  line: z.number().int().nonnegative(),
  targetName: z.string(),
  resolved: SymbolIdSchema.optional(),
  confidence: ConfidenceSchema,
});
export type ReferenceAdded = z.infer<typeof ReferenceAddedSchema>;

export const HunkSchema = z.object({
  oldStart: z.number().int().nonnegative(),
  oldLines: z.number().int().nonnegative(),
  newStart: z.number().int().nonnegative(),
  newLines: z.number().int().nonnegative(),
});
export type Hunk = z.infer<typeof HunkSchema>;

export const FILE_STATUSES = ["A", "M", "D", "R"] as const;
export const FileChangeSchema = z.object({
  path: z.string(),
  status: z.enum(FILE_STATUSES),
  oldPath: z.string().optional(),
  hunks: z.array(HunkSchema),
});
export type FileChange = z.infer<typeof FileChangeSchema>;

export const SPECIAL_KINDS = ["migration", "dependency", "env", "route", "lockfile"] as const;
export const SpecialKindSchema = z.enum(SPECIAL_KINDS);
export type SpecialKind = z.infer<typeof SpecialKindSchema>;

/**
 * A language-agnostic change detected by file pattern (PLAN §8 special extractors, §10 R7–R9).
 * `key` identifies the thing: migration sequence ("0042"), dependency ("dep:npm:react"), env var ("env:FOO"),
 * route ("route:GET /users/:id"), lockfile path.
 */
export const SpecialChangeSchema = z.object({
  kind: SpecialKindSchema,
  file: z.string(),
  changeType: ChangeTypeSchema,
  key: z.string(),
  before: z.string().optional(),
  after: z.string().optional(),
  meta: z.record(z.string(), z.union([z.string(), z.number(), z.array(z.string())])).optional(),
});
export type SpecialChange = z.infer<typeof SpecialChangeSchema>;

export const LaneChangeSetSchema = z.object({
  laneId: LaneIdSchema,
  baseCommit: z.string(),
  computedAt: IsoDateSchema,
  files: z.array(FileChangeSchema),
  symbolChanges: z.array(SymbolChangeSchema),
  referencesAdded: z.array(ReferenceAddedSchema),
  special: z.array(SpecialChangeSchema),
});
export type LaneChangeSet = z.infer<typeof LaneChangeSetSchema>;

// ---------- claims ----------

export const ClaimTargetSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("symbol"), symbolId: SymbolIdSchema }),
  z.object({ type: z.literal("path"), glob: z.string().min(1) }),
]);
export type ClaimTarget = z.infer<typeof ClaimTargetSchema>;

export const CLAIM_MODES = ["soft", "exclusive"] as const;
export const ClaimModeSchema = z.enum(CLAIM_MODES);
export type ClaimMode = z.infer<typeof ClaimModeSchema>;

export const ClaimSchema = z.object({
  id: z.string().min(1),
  laneId: LaneIdSchema,
  sessionId: z.string().optional(),
  target: ClaimTargetSchema,
  intent: z.string(),
  mode: ClaimModeSchema,
  createdAt: IsoDateSchema,
  expiresAt: IsoDateSchema,
});
export type Claim = z.infer<typeof ClaimSchema>;

// ---------- clashes ----------

export const CLASH_STATES = ["open", "acknowledged", "resolved", "suppressed"] as const;
export const ClashStateSchema = z.enum(CLASH_STATES);
export type ClashState = z.infer<typeof ClashStateSchema>;

export const ClashSchema = z.object({
  id: z.string().min(1),
  rule: RuleIdSchema,
  severity: SeveritySchema,
  confidence: ConfidenceSchema,
  lanes: z
    .tuple([LaneIdSchema, LaneIdSchema])
    .refine((l) => l[0] !== l[1], { message: "a clash needs two lanes" }),
  symbols: z.array(SymbolIdSchema),
  files: z.array(z.string()),
  summary: z.string(),
  detail: z.string(),
  suggestion: z.string(),
  firstSeenAt: IsoDateSchema,
  lastSeenAt: IsoDateSchema,
  state: ClashStateSchema,
});
export type Clash = z.infer<typeof ClashSchema>;

// ---------- merge plan & decisions ----------

export const MergeEdgeSchema = z.object({
  before: z.string(),
  after: z.string(),
  reason: z.string(),
  clashId: z.string().optional(),
});
export type MergeEdge = z.infer<typeof MergeEdgeSchema>;

export const MergePlanSchema = z.object({
  order: z.array(z.string()),
  edges: z.array(MergeEdgeSchema),
  cycles: z.array(z.array(z.string())),
  notes: z.array(z.string()),
});
export type MergePlan = z.infer<typeof MergePlanSchema>;

export const DecisionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("allow") }),
  z.object({ kind: z.literal("warn"), clashes: z.array(ClashSchema) }),
  z.object({ kind: z.literal("deny"), clashes: z.array(ClashSchema), reason: z.string() }),
]);
export type Decision = z.infer<typeof DecisionSchema>;
