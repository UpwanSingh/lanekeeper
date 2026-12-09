// Local IPC between the daemon and its clients (CLI, hooks, MCP server): newline-delimited JSON-RPC 2.0 over a
// unix socket / named pipe. Every method's params are validated with these schemas on the daemon side.
import { z } from "zod";
import { JSONRPC_VERSION } from "./rpc.ts";

export * from "./rpc.ts";

export const RpcRequestSchema = z.object({
  jsonrpc: z.literal(JSONRPC_VERSION),
  id: z.union([z.number(), z.string()]),
  method: z.string(),
  params: z.unknown().optional(),
});
export type RpcRequest = z.infer<typeof RpcRequestSchema>;

import { AgentKindSchema, ClaimModeSchema, ClaimTargetSchema, SeveritySchema } from "./model.ts";

/** Location of the caller, used to find its lane. */
const Where = z.object({ cwd: z.string().min(1) });

const TOKENS = z.number().int().min(0).max(1e12);
/** Token usage an agent reports for itself (MCP `lanekeeper_report_usage`, `lk usage import`). */
export const ReportedUsageSchema = z.strictObject({
  model: z.string().min(1).max(100),
  inputTokens: TOKENS,
  outputTokens: TOKENS,
  cacheRead: TOKENS.default(0),
  cacheWrite: TOKENS.default(0),
});
export type ReportedUsage = z.infer<typeof ReportedUsageSchema>;

export const PendingEditSchema = z.object({
  file: z.string().min(1),
  content: z.string().optional(),
  edits: z
    .array(z.object({ oldString: z.string(), newString: z.string(), replaceAll: z.boolean().optional() }))
    .optional(),
});

export const IpcParams = {
  ping: z.object({}).optional(),
  status: Where.extend({ refresh: z.boolean().optional() }).partial({ cwd: true }),
  checkEdit: Where.extend({
    sessionId: z.string().optional(),
    edit: PendingEditSchema,
    /** Don't count the introduced clashes as told to the session (its agent can't be shown them yet). */
    quiet: z.boolean().optional(),
    /** When the caller (a hook) stops waiting, epoch ms: clashes found after it aren't counted as told. */
    deadline: z.number().int().positive().optional(),
  }),
  recordEdit: Where.extend({
    sessionId: z.string().optional(),
    file: z.string().optional(),
    /** When the caller (a hook) stops waiting, epoch ms: clashes found after it aren't counted as told. */
    deadline: z.number().int().positive().optional(),
  }),
  sessionStart: Where.extend({
    sessionId: z.string().min(1),
    kind: AgentKindSchema,
    intent: z.string().max(200).optional(),
  }),
  sessionEnd: Where.extend({ sessionId: z.string().min(1), transcriptPath: z.string().optional() }),
  policyTest: Where.extend({ file: z.string().optional(), agentKind: AgentKindSchema.optional() }),
  auditVerify: Where,
  auditExport: Where.extend({ afterSeq: z.number().int().nonnegative().optional() }),
  sessionIntent: Where.extend({
    sessionId: z.string().min(1),
    intent: z.string().max(200),
    kind: AgentKindSchema.optional(),
    /** Only record the intent; for agents that can't be shown text when a prompt is submitted. */
    quiet: z.boolean().optional(),
    /** When the caller (a hook) stops waiting, epoch ms: clashes found after it aren't counted as told. */
    deadline: z.number().int().positive().optional(),
  }),
  claim: Where.extend({
    sessionId: z.string().optional(),
    target: ClaimTargetSchema,
    intent: z.string().min(1).max(500),
    mode: ClaimModeSchema.default("soft"),
    ttlMinutes: z
      .number()
      .int()
      .min(1)
      .max(24 * 60)
      .optional(),
  }),
  release: Where.extend({ claimId: z.string().optional(), all: z.boolean().optional() }),
  listClaims: z.object({}).optional(),
  clashes: Where.partial({ cwd: true }).extend({
    refresh: z.boolean().optional(),
    all: z.boolean().optional(),
    severity: SeveritySchema.optional(),
    since: z.string().optional(),
  }),
  ack: z.object({ clashId: z.string().min(1) }),
  explain: z.object({ clashId: z.string().min(1) }),
  touching: Where.extend({ file: z.string().min(1), symbol: z.string().optional() }),
  /**
   * The lane planner's name lookups (PLAN-V3 F4): symbol ids for each name (`login`, `AuthService.login`) and which
   * paths exist, on the base branch's index.
   */
  symbols: Where.extend({
    names: z.array(z.string().min(1).max(200)).max(200).optional(),
    paths: z.array(z.string().min(1).max(1000)).max(200).optional(),
  }),
  /** Files that changed together with each path in recent history on the base branch (the planner's evidence). */
  coChanges: Where.extend({
    paths: z.array(z.string().min(1).max(1000)).max(100),
    commits: z.number().int().min(1).max(2000).optional(),
  }),
  /** Blast-radius triage of the lane containing cwd (PLAN-V3 F1). */
  triage: Where,
  /** Repair briefs for the lane containing cwd: its R2/R3/R6 clashes where it has to change (PLAN-V3 F3). */
  repair: Where.extend({ clashId: z.string().min(1).max(100).optional() }),
  /**
   * Re-checks the lane after its agent's fix: resolved when the clash is gone and no new one appeared. `build` also
   * runs the config's build and test commands.
   */
  repairCheck: Where.extend({ clashId: z.string().min(1).max(100), build: z.boolean().optional() }),
  suppress: z.object({ clashId: z.string().min(1) }),
  mergePlan: z.object({}).optional(),
  reindex: z.object({}).optional(),
  syncStatus: z.object({}).optional(),
  usage: Where.extend({ by: z.enum(["agent", "lane", "day", "model", "session"]).optional() }).partial({
    cwd: true,
  }),
  ingestUsage: Where.extend({ sessionId: z.string().min(1), transcriptPath: z.string().min(1) }),
  reportUsage: z.object({ sessionId: z.string().min(1).max(200), usage: ReportedUsageSchema }),
  importUsage: z.object({ path: z.string().min(1), sessionId: z.string().min(1).max(200) }),
  shutdown: z.object({}).optional(),
} as const;

export type IpcMethod = keyof typeof IpcParams;
export type IpcParamsOf<M extends IpcMethod> = z.input<(typeof IpcParams)[M]>;
