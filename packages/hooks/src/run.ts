// `lanekeeper hook [--agent cursor|codex] <event>`: called by Claude Code (or Cursor, or Codex) on every session start, prompt
// and file edit. It must be fast and must never get in the agent's way: a hard deadline, at most one JSON object
// on stdout, exit 0 always. Anything unexpected is logged to ~/.lanekeeper/logs/hooks.log and the hook says
// nothing (Cursor's pre-tool-use gets an explicit allow, since it may treat a non-JSON reply as a block).
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { IpcResultOf, LaneLabels } from "@lanekeeper/daemon";
import { callDaemon, DaemonUnavailable, spawnDaemonProcess } from "@lanekeeper/daemon/client";
import { rotatingLog } from "@lanekeeper/daemon/log";
import type { AgentKind, Clash, IpcMethod, IpcParamsOf } from "@lanekeeper/protocol";
import * as z from "zod/mini";
import { checkEditReply, clashMessages, sessionBrief } from "./messages.ts";
import { patchEdits } from "./patch.ts";

/** Total time a hook may spend talking to the daemon (PLAN.md §14: hard 250 ms). */
export const HOOK_DEADLINE_MS = 250;

// zod/mini keeps the hook process light: it is loaded on every agent tool call.
const PayloadSchema = z.looseObject({
  session_id: z._default(z.string(), ""),
  cwd: z.string(),
  prompt: z.optional(z.string()),
  tool_name: z.optional(z.string()),
  tool_input: z.optional(z.record(z.string(), z.unknown())),
  transcript_path: z.optional(z.string()),
});
type Payload = z.infer<typeof PayloadSchema>;

const EditInput = z.looseObject({
  file_path: z.string(),
  old_string: z.string(),
  new_string: z.string(),
  replace_all: z.optional(z.boolean()),
});
const WriteInput = z.looseObject({ file_path: z.string(), content: z.string() });
const MultiEditInput = z.looseObject({
  file_path: z.string(),
  edits: z.array(
    z.looseObject({ old_string: z.string(), new_string: z.string(), replace_all: z.optional(z.boolean()) }),
  ),
});

// Cursor (cursor.com/docs/agent/hooks): `conversation_id` is the stable session id, `workspace_roots` stands in
// for a missing `cwd`, and the Write tool's input isn't documented, so its path and content are looked up under
// the names Cursor and other agents use and renamed to Claude Code's Write / Edit / MultiEdit inputs.
const CursorPayloadSchema = z.looseObject({
  conversation_id: z.optional(z.string()),
  session_id: z.optional(z.string()),
  cwd: z.optional(z.string()),
  workspace_roots: z.optional(z.array(z.string())),
  prompt: z.optional(z.string()),
  tool_name: z.optional(z.string()),
  tool_input: z.optional(z.record(z.string(), z.unknown())),
  transcript_path: z.optional(z.nullable(z.string())),
});
const CursorWriteInput = z.looseObject({
  file_path: z.optional(z.string()),
  path: z.optional(z.string()),
  target_file: z.optional(z.string()),
  content: z.optional(z.string()),
  contents: z.optional(z.string()),
  file_text: z.optional(z.string()),
  old_string: z.optional(z.string()),
  new_string: z.optional(z.string()),
  replace_all: z.optional(z.boolean()),
  edits: z.optional(z.array(z.unknown())),
});

/** Cursor's Write call in Claude Code's terms; the path alone (for post-tool-use) when nothing else is known. */
function claudeTool(
  input: unknown,
  cwd: string,
): { tool_name: string; tool_input: Record<string, unknown> } | null {
  const w = CursorWriteInput.safeParse(input);
  const path = w.success ? (w.data.file_path ?? w.data.path ?? w.data.target_file) : undefined;
  if (!w.success || !path) return null;
  const file_path = isAbsolute(path) ? path : resolve(cwd, path);
  const content = w.data.content ?? w.data.contents ?? w.data.file_text;
  if (content !== undefined) return { tool_name: "Write", tool_input: { file_path, content } };
  if (w.data.old_string !== undefined) return { tool_name: "Edit", tool_input: { ...w.data, file_path } };
  return { tool_name: w.data.edits ? "MultiEdit" : "Write", tool_input: { ...w.data, file_path } };
}

export interface HookIO {
  stdin: () => Promise<string>;
  write: (text: string) => void;
  /** Override the daemon deadline (tests). */
  timeoutMs?: number;
  /** Auto-start a missing daemon (default true). */
  spawn?: boolean;
}

function readProcessStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

const processIO: HookIO = { stdin: readProcessStdin, write: (text) => process.stdout.write(text) };

function logError(event: string, err: unknown): void {
  const dir = join(process.env.LANEKEEPER_HOME ?? join(homedir(), ".lanekeeper"), "logs");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return; // nowhere to write; the hook still fails open
  }
  rotatingLog(
    join(dir, "hooks.log"),
    1024 * 1024,
    2,
  )(`${event}: ${err instanceof Error ? err.message : String(err)}`);
}

/** Claude Code caps additionalContext and reasons at 10,000 characters. */
const MAX_TEXT = 9_500;

type Output = Record<string, unknown> | null;
type EditOp = { oldString: string; newString: string; replaceAll: boolean };
/** A file change an agent is about to make: the whole new content, or string replacements. */
type Edit = { file: string; content: string } | { file: string; edits: EditOp[] };
type Call = <M extends IpcMethod>(m: M, params: IpcParamsOf<M>) => Promise<IpcResultOf<M>>;

/** What a hook has to say, before it is put in the agent's format. */
type Reply = { deny: string } | { context: string } | null;

/** `self` is the agent's lane: it gets the repair line for clashes where its own uses broke. */
function clashContext(heading: string, clashes: Clash[], labels: LaneLabels, self?: string): Reply {
  return clashes.length ? { context: `${heading}\n\n${clashMessages(clashes, labels, self)}` } : null;
}

/** How one agent's hooks talk: its payload (in Claude Code's terms) and the JSON it expects back. */
interface Agent {
  kind: AgentKind;
  payload(raw: unknown): Payload;
  /** The file changes a tool call makes, when the agent describes them its own way (default: Claude Code's tools). */
  edits?(p: Payload): Edit[];
  /** False when the agent can't be shown text on prompt submission (its clashes then wait for a later hook). */
  promptContext: boolean;
  /** False when warn-mode text can't reach the agent before an edit (it then arrives after the edit). */
  preEditContext: boolean;
  output(event: string, reply: Reply): Output;
}

const CLAUDE_EVENTS: Record<string, string> = {
  "session-start": "SessionStart",
  "user-prompt-submit": "UserPromptSubmit",
  "pre-tool-use": "PreToolUse",
  "post-tool-use": "PostToolUse",
};

const claudeCode: Agent = {
  kind: "claude-code",
  payload: (raw) => PayloadSchema.parse(raw),
  promptContext: true,
  preEditContext: true,
  output(event, reply) {
    const hookEventName = CLAUDE_EVENTS[event];
    if (!reply || !hookEventName) return null;
    if ("deny" in reply)
      return {
        hookSpecificOutput: {
          hookEventName,
          permissionDecision: "deny",
          permissionDecisionReason: reply.deny.slice(0, MAX_TEXT),
        },
      };
    // Context only, never "allow": that would skip the user's permission prompt.
    return { hookSpecificOutput: { hookEventName, additionalContext: reply.context.slice(0, MAX_TEXT) } };
  },
};

const cursor: Agent = {
  kind: "cursor",
  payload(raw) {
    const c = CursorPayloadSchema.parse(raw);
    const cwd = c.cwd ?? c.workspace_roots?.[0] ?? process.cwd();
    const tool = c.tool_name === "Write" ? claudeTool(c.tool_input, cwd) : null;
    return {
      ...c,
      ...(tool ?? {}),
      session_id: c.conversation_id ?? c.session_id ?? "",
      cwd,
      transcript_path: c.transcript_path ?? undefined,
    };
  },
  promptContext: false,
  // preToolUse has no context field (ADR 0008): warn-mode clashes arrive with postToolUse.
  preEditContext: false,
  output(event, reply) {
    if (event === "pre-tool-use") {
      if (reply && "deny" in reply)
        return {
          permission: "deny",
          agent_message: reply.deny.slice(0, MAX_TEXT),
          user_message: "Lanekeeper blocked this edit: it clashes with another lane.",
        };
      return { permission: "allow" };
    }
    if (event === "user-prompt-submit") return { continue: true };
    return reply && "context" in reply ? { additional_context: reply.context.slice(0, MAX_TEXT) } : null;
  },
};

// Codex (learn.chatgpt.com/docs/hooks, ADR 0030): Claude Code's payload and replies, except that file edits are
// one apply_patch call whose patch text is tool_input.command, and transcript_path may be null.
const CodexPayloadSchema = z.looseObject({
  session_id: z._default(z.string(), ""),
  cwd: z.string(),
  prompt: z.optional(z.string()),
  tool_name: z.optional(z.string()),
  tool_input: z.optional(z.record(z.string(), z.unknown())),
  transcript_path: z.optional(z.nullable(z.string())),
});

const codex: Agent = {
  kind: "codex",
  payload(raw) {
    const c = CodexPayloadSchema.parse(raw);
    return { ...c, transcript_path: c.transcript_path ?? undefined };
  },
  edits(p) {
    const command = p.tool_input?.command;
    return p.tool_name === "apply_patch" && typeof command === "string" ? patchEdits(command, p.cwd) : [];
  },
  promptContext: true,
  preEditContext: true,
  output: claudeCode.output,
};

const AGENTS: Record<string, Agent> = { "claude-code": claudeCode, cursor, codex };

const toEdit = (e: {
  old_string: string;
  new_string: string;
  replace_all?: boolean | undefined;
}): EditOp => ({
  oldString: e.old_string,
  newString: e.new_string,
  replaceAll: e.replace_all ?? false,
});

/** The pending file change described by an Edit / Write / MultiEdit tool call, or null for other tools. */
export function pendingEdit(
  toolName: string | undefined,
  input: Record<string, unknown> | undefined,
): Edit | null {
  if (toolName === "Write") {
    const w = WriteInput.safeParse(input);
    return w.success ? { file: w.data.file_path, content: w.data.content } : null;
  }
  if (toolName === "Edit") {
    const e = EditInput.safeParse(input);
    return e.success ? { file: e.data.file_path, edits: [toEdit(e.data)] } : null;
  }
  if (toolName === "MultiEdit") {
    const m = MultiEditInput.safeParse(input);
    return m.success ? { file: m.data.file_path, edits: m.data.edits.map(toEdit) } : null;
  }
  return null;
}

/** The tool call's files: the pending edits, or just the path when an edit itself couldn't be read. */
interface ToolFiles {
  edits: Edit[];
  files: string[];
}

/** `deadline`: when this hook stops waiting; the daemon counts clashes as told only if it answers before then. */
async function handle(
  event: string,
  p: Payload,
  tool: ToolFiles,
  call: Call,
  agent: Agent,
  deadline: number,
): Promise<Reply> {
  const session = p.session_id ? { sessionId: p.session_id } : {};
  const { edits, files } = tool;
  switch (event) {
    case "session-start": {
      const { status: s } = await call("sessionStart", {
        cwd: p.cwd,
        sessionId: p.session_id || "unknown",
        kind: agent.kind,
      });
      // Lanes on teammates' machines (team sync) are briefed like local ones.
      return s.laneId
        ? { context: sessionBrief({ ...s, laneId: s.laneId, lanes: [...s.lanes, ...(s.remoteLanes ?? [])] }) }
        : null;
    }
    case "user-prompt-submit": {
      if (!p.prompt || !p.session_id) return null;
      const r = await call("sessionIntent", {
        cwd: p.cwd,
        sessionId: p.session_id,
        intent: p.prompt.slice(0, 200),
        kind: agent.kind,
        ...(agent.promptContext ? {} : { quiet: true }),
        deadline,
      });
      return clashContext("New since your last message:", r.clashes, r.labels, r.laneId);
    }
    case "pre-tool-use": {
      // One tool call can change several files (a Codex patch): each is checked, and the first block wins.
      const contexts: string[] = [];
      for (const edit of edits) {
        // An agent that can't be shown warn-mode text before the edit gets it after: the check then mustn't mark
        // the clashes as heard, or the post-edit hook would drop them.
        const r = await call("checkEdit", {
          cwd: dirname(edit.file),
          ...session,
          edit,
          ...(agent.preEditContext ? {} : { quiet: true }),
          deadline,
        });
        const reply = checkEditReply(r);
        if (reply && "deny" in reply) return reply;
        if (reply && "context" in reply) contexts.push(reply.context);
      }
      return contexts.length ? { context: contexts.join("\n\n") } : null;
    }
    case "post-tool-use": {
      const clashes = new Map<string, Clash>();
      let labels: LaneLabels = {};
      let self: string | undefined;
      for (const file of files) {
        const r = await call("recordEdit", { cwd: dirname(file), ...session, file, deadline });
        for (const c of r.clashes) clashes.set(c.id, c);
        labels = { ...labels, ...r.labels };
        self ??= r.laneId;
      }
      return clashContext(
        "Your last edit created a clash with another lane:",
        [...clashes.values()],
        labels,
        self,
      );
    }
    case "session-end": {
      if (p.session_id)
        await call("sessionEnd", {
          cwd: p.cwd,
          sessionId: p.session_id,
          ...(p.transcript_path ? { transcriptPath: p.transcript_path } : {}),
        });
      return null;
    }
    case "stop":
      // The turn ended: fold any new transcript usage in now (SessionEnd may never fire). Incremental, so this
      // and a later SessionEnd never double-count.
      if (p.session_id && p.transcript_path)
        await call("ingestUsage", { cwd: p.cwd, sessionId: p.session_id, transcriptPath: p.transcript_path });
      return null;
    default:
      throw new Error(`unknown hook event "${event}"`);
  }
}

function deadlineMs(io: HookIO): number {
  if (io.timeoutMs !== undefined) return io.timeoutMs;
  const fromEnv = Number(process.env.LANEKEEPER_HOOK_TIMEOUT_MS);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : HOOK_DEADLINE_MS;
}

/** Rejects when `promise` hasn't settled by `deadline` (epoch ms). */
function beforeDeadline<T>(promise: Promise<T>, deadline: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new DaemonUnavailable("hook input did not arrive in time")),
      Math.max(1, deadline - Date.now()),
    );
    timer.unref?.();
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** Splits `[--agent <name>] <event>`; unknown agents are an error (logged, hook stays silent). */
function parseArgs(args: string[]): { event: string; agent: Agent } {
  const i = args.indexOf("--agent");
  const name = i >= 0 ? (args[i + 1] ?? "") : "claude-code";
  const rest = i >= 0 ? [...args.slice(0, i), ...args.slice(i + 2)] : args;
  const agent = AGENTS[name];
  if (!agent) throw new Error(`unknown agent "${name}"`);
  return { event: rest[0] ?? "", agent };
}

export async function runHook(args: string[], io: HookIO = processIO): Promise<number> {
  const deadline = Date.now() + deadlineMs(io);
  let event = args.at(-1) ?? "";
  let agent: Agent = claudeCode;
  try {
    ({ event, agent } = parseArgs(args));
    const payload = agent.payload(JSON.parse(await beforeDeadline(io.stdin(), deadline)));
    // Edits are routed to the daemon of the repository that contains the edited file, which need not be the
    // session's working directory.
    const one = agent.edits ? null : pendingEdit(payload.tool_name, payload.tool_input);
    const edits = agent.edits ? agent.edits(payload) : one ? [one] : [];
    const path = payload.tool_input?.file_path;
    const files = edits.length ? edits.map((e) => e.file) : typeof path === "string" ? [path] : [];
    const where = files[0] ? dirname(files[0]) : payload.cwd;
    const call = <M extends IpcMethod>(method: M, params: IpcParamsOf<M>) =>
      callDaemon(where, method, params, {
        timeoutMs: Math.max(1, deadline - Date.now()),
        ...(io.spawn === false ? {} : { spawn: spawnDaemonProcess }),
      });
    const reply = await beforeDeadline(
      handle(event, payload, { edits, files }, call, agent, deadline),
      deadline + 50,
    );
    const out = agent.output(event, reply);
    if (out) io.write(`${JSON.stringify(out)}\n`);
  } catch (err) {
    // A daemon that is starting or absent is normal (the next call will find it); everything else is logged.
    if (!(err instanceof DaemonUnavailable)) logError(event, err);
    const fallback = agent.output(event, null);
    if (fallback) io.write(`${JSON.stringify(fallback)}\n`);
  }
  return 0;
}
