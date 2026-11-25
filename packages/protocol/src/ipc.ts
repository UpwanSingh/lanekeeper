// Local IPC between the daemon and its clients (CLI, hooks, MCP server): newline-delimited JSON-RPC 2.0 over a
// unix socket / named pipe. Every method's params are validated with these schemas on the daemon side.
import { z } from "zod";
import { AgentKindSchema, ClaimModeSchema, ClaimTargetSchema, SeveritySchema } from "./model.ts";

export const JSONRPC_VERSION = "2.0";

export const RpcRequestSchema = z.object({
  jsonrpc: z.literal(JSONRPC_VERSION),
  id: z.union([z.number(), z.string()]),
  method: z.string(),
  params: z.unknown().optional(),
});
export type RpcRequest = z.infer<typeof RpcRequestSchema>;

export interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

export type RpcResponse =
  | { jsonrpc: "2.0"; id: number | string; result: unknown }
  | { jsonrpc: "2.0"; id: number | string | null; error: RpcError };

export const RPC_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  /** The cwd/file isn't inside a known worktree of this repository. */
  noLane: -32001,
} as const;

/** Location of the caller, used to find its lane. */
const Where = z.object({ cwd: z.string().min(1) });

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
  checkEdit: Where.extend({ sessionId: z.string().optional(), edit: PendingEditSchema }),
  recordEdit: Where.extend({ sessionId: z.string().optional(), file: z.string().optional() }),
  sessionStart: Where.extend({
    sessionId: z.string().min(1),
    kind: AgentKindSchema,
    intent: z.string().max(200).optional(),
  }),
  sessionEnd: Where.extend({ sessionId: z.string().min(1), transcriptPath: z.string().optional() }),
  sessionIntent: Where.extend({ sessionId: z.string().min(1), intent: z.string().max(200) }),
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
    all: z.boolean().optional(),
    severity: SeveritySchema.optional(),
    since: z.string().optional(),
  }),
  ack: z.object({ clashId: z.string().min(1) }),
  explain: z.object({ clashId: z.string().min(1) }),
  suppress: z.object({ clashId: z.string().min(1) }),
  mergePlan: z.object({}).optional(),
  reindex: z.object({}).optional(),
  syncStatus: z.object({}).optional(),
  usage: z.object({ by: z.enum(["agent", "lane", "day", "model"]).optional() }).optional(),
  shutdown: z.object({}).optional(),
} as const;

export type IpcMethod = keyof typeof IpcParams;
export type IpcParamsOf<M extends IpcMethod> = z.input<(typeof IpcParams)[M]>;
