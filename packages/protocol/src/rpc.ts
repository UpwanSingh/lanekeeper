// JSON-RPC envelope types and codes without zod (used by the lightweight IPC client).
export const JSONRPC_VERSION = "2.0";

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
