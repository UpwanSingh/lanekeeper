// `lanekeeper hook <event>`: called by Claude Code on every session start, prompt and file edit. It must be
// fast and must never get in the agent's way: a hard deadline, at most one JSON object on stdout, exit 0
// always. Anything unexpected is logged to ~/.lanekeeper/logs/hooks.log and the hook says nothing.
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { CheckEditResult, LaneLabels, StatusResult } from "@lanekeeper/daemon";
import { callDaemon, DaemonUnavailable, spawnDaemonProcess } from "@lanekeeper/daemon/client";
import { rotatingLog } from "@lanekeeper/daemon/log";
import type { Clash, IpcMethod, IpcParamsOf } from "@lanekeeper/protocol";
import * as z from "zod/mini";
import { clashMessages, sessionBrief } from "./messages.ts";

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
type Edit = NonNullable<ReturnType<typeof pendingEdit>>;
type Call = <M extends IpcMethod>(m: M, params: IpcParamsOf<M>) => Promise<unknown>;

function context(event: string, text: string): Output {
  return { hookSpecificOutput: { hookEventName: event, additionalContext: text.slice(0, MAX_TEXT) } };
}

function clashContext(event: string, heading: string, clashes: Clash[], labels: LaneLabels): Output {
  return clashes.length ? context(event, `${heading}\n\n${clashMessages(clashes, labels)}`) : null;
}

const toEdit = (e: { old_string: string; new_string: string; replace_all?: boolean | undefined }) => ({
  oldString: e.old_string,
  newString: e.new_string,
  replaceAll: e.replace_all ?? false,
});

/** The pending file change described by an Edit / Write / MultiEdit tool call, or null for other tools. */
export function pendingEdit(toolName: string | undefined, input: Record<string, unknown> | undefined) {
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

async function handle(event: string, p: Payload, edit: Edit | null, call: Call): Promise<Output> {
  const session = p.session_id ? { sessionId: p.session_id } : {};
  switch (event) {
    case "session-start": {
      await call("sessionStart", { cwd: p.cwd, sessionId: p.session_id || "unknown", kind: "claude-code" });
      const s = (await call("status", { cwd: p.cwd })) as StatusResult;
      return s.laneId ? context("SessionStart", sessionBrief({ ...s, laneId: s.laneId })) : null;
    }
    case "user-prompt-submit": {
      if (!p.prompt || !p.session_id) return null;
      const r = (await call("sessionIntent", {
        cwd: p.cwd,
        sessionId: p.session_id,
        intent: p.prompt.slice(0, 200),
        kind: "claude-code",
      })) as {
        clashes: Clash[];
        labels: LaneLabels;
      };
      return clashContext("UserPromptSubmit", "New since your last message:", r.clashes, r.labels);
    }
    case "pre-tool-use": {
      if (!edit) return null;
      const r = (await call("checkEdit", { cwd: dirname(edit.file), ...session, edit })) as CheckEditResult;
      if (r.decision.kind === "deny") {
        const reason = `${clashMessages(r.decision.clashes, r.labels)}\n\nThis repository runs Lanekeeper in block mode. Change your approach instead of retrying the same edit.`;
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: reason.slice(0, MAX_TEXT),
          },
        };
      }
      // Warn mode: no permission decision (that would bypass the user's prompt), just what Claude should know.
      return clashContext(
        "PreToolUse",
        "This edit would create a clash with another lane:",
        r.introduced,
        r.labels,
      );
    }
    case "post-tool-use": {
      if (!edit) return null;
      const r = (await call("recordEdit", { cwd: dirname(edit.file), ...session, file: edit.file })) as {
        clashes: Clash[];
        labels: LaneLabels;
      };
      return clashContext(
        "PostToolUse",
        "Your last edit created a clash with another lane:",
        r.clashes,
        r.labels,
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

export async function runHook(args: string[], io: HookIO = processIO): Promise<number> {
  const event = args[0] ?? "";
  const deadline = Date.now() + deadlineMs(io);
  try {
    const payload = PayloadSchema.parse(JSON.parse(await beforeDeadline(io.stdin(), deadline)));
    // Edits are routed to the daemon of the repository that contains the edited file, which need not be the
    // session's working directory.
    const edit = pendingEdit(payload.tool_name, payload.tool_input);
    const where = edit ? dirname(edit.file) : payload.cwd;
    const call = <M extends IpcMethod>(method: M, params: IpcParamsOf<M>) =>
      callDaemon(where, method, params, {
        timeoutMs: Math.max(1, deadline - Date.now()),
        ...(io.spawn === false ? {} : { spawn: spawnDaemonProcess }),
      });
    const out = await beforeDeadline(handle(event, payload, edit, call), deadline + 50);
    if (out) io.write(`${JSON.stringify(out)}\n`);
  } catch (err) {
    // A daemon that is starting or absent is normal (the next call will find it); everything else is logged.
    if (!(err instanceof DaemonUnavailable)) logError(event, err);
  }
  return 0;
}
