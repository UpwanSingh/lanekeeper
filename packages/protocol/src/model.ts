import { z } from "zod";
import { RULE_NAMES, type RuleId } from "./names.ts";
import { isPlainLine, plainText } from "./text.ts";

export { RULE_NAMES, type RuleId } from "./names.ts";

export const AgentKindSchema = z.enum([
  "claude-code",
  "cursor",
  "codex",
  "copilot",
  "devin",
  "human",
  "other",
]);
export type AgentKind = z.infer<typeof AgentKindSchema>;

export const AgentSessionSchema = z.object({
  sessionId: z.string().min(1),
  kind: AgentKindSchema,
  laneId: z.string(),
  startedAt: z.string(),
  lastSeenAt: z.string(),
  intent: z.string().optional(),
});
export type AgentSession = z.infer<typeof AgentSessionSchema>;

export const LaneStatusSchema = z.enum(["active", "idle", "stale", "merged"]);
export type LaneStatus = z.infer<typeof LaneStatusSchema>;

export const LaneSchema = z.object({
  id: z.string(),
  repoId: z.string(),
  worktreePath: z.string(),
  laneLabel: z.string(),
  branch: z.string().nullable(),
  baseRef: z.string(),
  baseCommit: z.string(),
  headCommit: z.string().nullable(),
  machineId: z.string(),
  owner: z.object({ githubLogin: z.string().optional(), name: z.string().optional() }),
  agents: z.array(AgentSessionSchema),
  lastActivityAt: z.string(),
  status: LaneStatusSchema,
});
export type Lane = z.infer<typeof LaneSchema>;

export const SymbolKindSchema = z.enum([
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
]);
export type SymbolKind = z.infer<typeof SymbolKindSchema>;

export const RangeSchema = z.object({ startLine: z.number().int(), endLine: z.number().int() });

const HashesSchema = z.object({ signatureHash: z.string(), bodyHash: z.string() });

/** Accepted argument counts of a callable; `max: null` means variadic. */
export const AritySchema = z.object({
  min: z.number().int().min(0),
  max: z.number().int().min(0).nullable(),
  /** Names accepted as keyword arguments (Python); null when `**kwargs` accepts any. Absent = unknown. */
  keywords: z.array(z.string()).nullable().optional(),
  /**
   * Python: the required positional parameters in order ("" for a positional-only one, which can't be filled by
   * keyword). Arguments fill them from the left; each one past them must come by keyword, or the call breaks even
   * when its argument count fits. Absent = none, or unknown.
   */
  requiredPositional: z.array(z.string()).optional(),
  /** Python: required keyword-only parameters (after `*` or `*args`), each of which a call must pass by name. */
  requiredKeywords: z.array(z.string()).optional(),
});
export type Arity = z.infer<typeof AritySchema>;

export const SymbolDefSchema = HashesSchema.extend({
  id: z.string(),
  kind: SymbolKindSchema,
  name: z.string(),
  qualifiedName: z.string(),
  file: z.string(),
  range: RangeSchema,
  exported: z.boolean(),
  signatureText: z.string().optional(),
});
export type SymbolDef = z.infer<typeof SymbolDefSchema>;

export const ChangeTypeSchema = z.enum([
  "added",
  "removed",
  "body_changed",
  "signature_changed",
  "renamed",
  "moved",
]);
export type ChangeType = z.infer<typeof ChangeTypeSchema>;

export const SymbolChangeSchema = z.object({
  laneId: z.string(),
  symbolId: z.string(),
  kind: SymbolKindSchema,
  changeType: ChangeTypeSchema,
  renamedTo: z.string().optional(),
  exported: z.boolean(),
  before: HashesSchema.optional(),
  after: HashesSchema.optional(),
  /** Arity before/after for callables, so rules can tell compatible signature changes from breaking ones. */
  arityBefore: AritySchema.optional(),
  arityAfter: AritySchema.optional(),
  /**
   * A shape change (class, interface, object type) that keeps every member and only adds members declared
   * optional: code that builds or reads the old shape still compiles, so R6 doesn't warn.
   */
  additive: z.boolean().optional(),
  /** Local only: the new signature text, used in agent-facing messages. Stripped before sync. */
  signatureText: z.string().optional(),
  /** Local only: line range of the symbol in the lane's current version. */
  range: RangeSchema.optional(),
  /** Rules silenced by a `lanekeeper-ignore` comment at the definition ("*" = all rules). */
  suppressedRules: z.array(z.string()).optional(),
});
export type SymbolChange = z.infer<typeof SymbolChangeSchema>;

export const ReferenceAddedSchema = z.object({
  laneId: z.string(),
  fromSymbolId: z.string().nullable(),
  file: z.string(),
  line: z.number().int(),
  targetName: z.string(),
  resolved: z.string().optional(),
  confidence: z.number().min(0).max(1),
  /** Argument count when the reference is a call or `new` expression without spreads. */
  argCount: z.number().int().min(0).optional(),
  /** Keyword argument names the call passes (Python). */
  keywords: z.array(z.string()).optional(),
  /** How the name is used: call, new, type, jsx, decorator or identifier. */
  usage: z.enum(["call", "new", "type", "jsx", "decorator", "identifier"]).optional(),
  /** Rules silenced by a `lanekeeper-ignore` comment on this line ("*" = all rules). */
  suppressedRules: z.array(z.string()).optional(),
});
export type ReferenceAdded = z.infer<typeof ReferenceAddedSchema>;

export const HunkSchema = z.object({
  oldStart: z.number().int(),
  oldLines: z.number().int(),
  newStart: z.number().int(),
  newLines: z.number().int(),
});
export type Hunk = z.infer<typeof HunkSchema>;

export const FileStatusSchema = z.enum(["A", "M", "D", "R"]);
export type FileStatus = z.infer<typeof FileStatusSchema>;

export const FileChangeSchema = z.object({
  path: z.string(),
  status: FileStatusSchema,
  oldPath: z.string().optional(),
  hunks: z.array(HunkSchema),
  /**
   * The git blob id of the file's new content (keyed in hashed sync). Equal on two lanes means both end with the same
   * file, which merges cleanly, so R4 doesn't report it; across machines that is the only way to tell.
   */
  contentHash: z.string().max(128).optional(),
});
export type FileChange = z.infer<typeof FileChangeSchema>;

export const SpecialChangeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("migration"),
    file: z.string(),
    /** Migrations directory; sequences only collide within one directory. Defaults to the file's directory. */
    dir: z.string().optional(),
    /** Sequence number or timestamp parsed from the filename, as written (e.g. "0042", "20261125093000"). */
    seq: z.string(),
    seqType: z.enum(["number", "timestamp"]),
    tables: z.array(z.string()),
  }),
  z.object({
    kind: z.literal("dependency"),
    file: z.string(),
    ecosystem: z.enum(["npm", "pypi", "go", "cargo"]),
    name: z.string(),
    before: z.string().optional(),
    after: z.string().optional(),
  }),
  z.object({ kind: z.literal("lockfile"), file: z.string() }),
  z.object({
    kind: z.literal("env"),
    file: z.string(),
    name: z.string(),
    /** Hash of the example/default value when one is declared (.env.example); absent for code reads. */
    valueHash: z.string().optional(),
  }),
  z.object({ kind: z.literal("route"), file: z.string(), method: z.string(), path: z.string() }),
]);
export type SpecialChange = z.infer<typeof SpecialChangeSchema>;

export const LaneChangeSetSchema = z.object({
  laneId: z.string(),
  baseCommit: z.string(),
  computedAt: z.string(),
  files: z.array(FileChangeSchema),
  symbolChanges: z.array(SymbolChangeSchema),
  referencesAdded: z.array(ReferenceAddedSchema),
  special: z.array(SpecialChangeSchema),
});
export type LaneChangeSet = z.infer<typeof LaneChangeSetSchema>;

/**
 * Bounds on globs (policy rules, config ignore lists, claims). The matcher is linear in the path whatever the glob
 * (rules/glob.ts); the caps bound its size and so the work per match.
 */
export const MAX_GLOB_LENGTH = 512;
export const MAX_GLOB_SEGMENTS = 64;
const segmentsWithin = (s: string) => s.split("/").length <= MAX_GLOB_SEGMENTS;
const SEGMENTS_MESSAGE = `at most ${MAX_GLOB_SEGMENTS} "/"-separated segments`;

/** A glob as people write it in a policy or config file. */
export const GlobSchema = z
  .string()
  .min(1)
  .max(MAX_GLOB_LENGTH)
  .refine(isPlainLine, "a single line without control characters")
  .refine(segmentsWithin, SEGMENTS_MESSAGE);

/**
 * A claim target travels to other machines and into their agents' messages, so it is one plain line. It may be
 * longer than a glob in a file: in hashed mode every segment becomes a 17-character token.
 */
export const MAX_CLAIM_TARGET_LENGTH = 2048;

export const ClaimTargetSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("symbol"), symbolId: plainText(MAX_CLAIM_TARGET_LENGTH).min(1) }),
  z.object({
    type: z.literal("path"),
    glob: plainText(MAX_CLAIM_TARGET_LENGTH).min(1).refine(segmentsWithin, SEGMENTS_MESSAGE),
  }),
]);
export type ClaimTarget = z.infer<typeof ClaimTargetSchema>;

export const ClaimModeSchema = z.enum(["soft", "exclusive"]);
export type ClaimMode = z.infer<typeof ClaimModeSchema>;

export const ClaimSchema = z.object({
  id: z.string(),
  laneId: z.string(),
  sessionId: z.string().optional(),
  target: ClaimTargetSchema,
  intent: z.string(),
  mode: ClaimModeSchema,
  createdAt: z.string(),
  expiresAt: z.string(),
});
export type Claim = z.infer<typeof ClaimSchema>;

export const RuleIdSchema = z.enum(Object.keys(RULE_NAMES) as [RuleId, ...RuleId[]]);

export const SeveritySchema = z.enum(["info", "warn", "high"]);
export type Severity = z.infer<typeof SeveritySchema>;

export const SEVERITY_RANK: Record<Severity, number> = { info: 0, warn: 1, high: 2 };

export const ClashStateSchema = z.enum(["open", "acknowledged", "resolved", "suppressed"]);
export type ClashState = z.infer<typeof ClashStateSchema>;

/** Where a clash shows up in one lane — used for agent messages and CI annotations. */
export const ClashLocationSchema = z.object({
  laneId: z.string(),
  file: z.string(),
  line: z.number().int().optional(),
});
export type ClashLocation = z.infer<typeof ClashLocationSchema>;

export const ClashSchema = z.object({
  id: z.string(),
  rule: RuleIdSchema,
  severity: SeveritySchema,
  confidence: z.number().min(0).max(1),
  lanes: z.tuple([z.string(), z.string()]),
  symbols: z.array(z.string()),
  files: z.array(z.string()),
  summary: z.string(),
  detail: z.string(),
  suggestion: z.string(),
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
  state: ClashStateSchema,
  locations: z.array(ClashLocationSchema).optional(),
  /** Hash of the inputs that produced the clash; an acknowledgement lapses when it changes. */
  fingerprint: z.string().optional(),
});
export type Clash = z.infer<typeof ClashSchema>;

export const MergePlanSchema = z.object({
  order: z.array(z.string()),
  edges: z.array(
    z.object({ before: z.string(), after: z.string(), reason: z.string(), clashId: z.string().optional() }),
  ),
  cycles: z.array(z.array(z.string())),
  notes: z.array(z.string()),
});
export type MergePlan = z.infer<typeof MergePlanSchema>;

export type Decision =
  | { kind: "allow" }
  | { kind: "warn"; clashes: Clash[] }
  | { kind: "deny"; clashes: Clash[]; reason: string };
