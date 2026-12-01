import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join, resolve } from "node:path";
import { realPath, repoLocation } from "@lanekeeper/analysis/git";
import type { IpcMethod, IpcParamsOf } from "@lanekeeper/protocol";
import { JSONRPC_VERSION, type RpcResponse } from "@lanekeeper/protocol/rpc";
import { daemonPaths, daemonSocket } from "./paths.ts";
import type { IpcResultOf } from "./server.ts";

/** No daemon answered in time (not running, starting, or hung). Callers on hot paths treat this as "no opinion". */
export class DaemonUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DaemonUnavailable";
  }
}

/** The daemon answered with a JSON-RPC error. */
export class DaemonError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = "DaemonError";
    this.code = code;
  }
}

export interface CallOptions {
  /** Hard deadline for the whole call, including any auto-start (default 10 s). */
  timeoutMs?: number;
  /**
   * Starts a daemon for the repository when none is listening (the CLI spawns a detached process). Returning
   * the child lets the call fail at once if that daemon exits during start-up.
   */
  spawn?: (repoRoot: string) => ChildProcess | undefined;
}

let nextId = 1;

function once(socketPath: string, method: string, params: unknown, deadline: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const sock = connect(socketPath);
    let buf = "";
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      fn();
    };
    const timer = setTimeout(
      () => finish(() => reject(new DaemonUnavailable(`daemon did not answer ${method} in time`))),
      Math.max(1, deadline - Date.now()),
    );
    sock.setEncoding("utf8");
    sock.on("connect", () =>
      sock.write(`${JSON.stringify({ jsonrpc: JSONRPC_VERSION, id: nextId++, method, params })}\n`),
    );
    sock.on("data", (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const res = JSON.parse(buf.slice(0, nl)) as RpcResponse;
      finish(() =>
        "error" in res ? reject(new DaemonError(res.error.code, res.error.message)) : resolve(res.result),
      );
    });
    sock.on("error", (err: NodeJS.ErrnoException) =>
      finish(() => reject(new DaemonUnavailable(`daemon not reachable (${err.code ?? err.message})`))),
    );
    sock.on("close", () => finish(() => reject(new DaemonUnavailable("daemon closed the connection"))));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function statOrNull(path: string) {
  try {
    return statSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT" || (err as NodeJS.ErrnoException).code === "ENOTDIR")
      return null;
    throw err;
  }
}

/**
 * Worktree root and git common dir found by reading `.git` entries, without starting git (hooks run on every
 * tool call). Handles linked worktrees (`.git` file → gitdir → `commondir`). Returns null when it can't tell
 * (no repository found, or GIT_DIR overrides discovery) and the caller falls back to git.
 */
export function findRepoFast(cwd: string): { root: string; commonDir: string } | null {
  if (process.env.GIT_DIR) return null;
  let dir = resolve(cwd);
  for (;;) {
    const dotGit = join(dir, ".git");
    const st = statOrNull(dotGit);
    if (st?.isDirectory()) return { root: realPath(dir), commonDir: realPath(dotGit) };
    if (st?.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
      if (!m) return null;
      const gitdir = resolve(dir, m[1]!.trim());
      const commondir = statOrNull(join(gitdir, "commondir"))
        ? readFileSync(join(gitdir, "commondir"), "utf8").trim()
        : ".";
      return { root: realPath(dir), commonDir: realPath(resolve(gitdir, commondir)) };
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * A Bun-compiled single-file binary: the program is the executable itself, and `argv[1]` is a path inside its
 * embedded file system (`/$bunfs/…`, or `…~BUN…` on Windows), not a script to pass back to it.
 */
function compiledBinary(entry: string): boolean {
  return entry.startsWith("/$bunfs/") || entry.includes("~BUN");
}

/** Starts a detached daemon for `root` by re-running this program (the lanekeeper CLI) with `daemon run`. */
/**
 * `lk daemon run`'s exit code when another daemon already holds the repository (it won a start at the same moment).
 * Not a failed start: whoever spawned this process keeps waiting for that daemon to answer.
 */
export const DAEMON_ALREADY_RUNNING_EXIT = 75;

export function spawnDaemonProcess(root: string): ChildProcess | undefined {
  const entry = process.argv[1];
  if (!entry) return undefined;
  const program = compiledBinary(entry) ? [] : [entry];
  const child = spawn(process.execPath, [...program, "daemon", "run", "--repo", root], {
    cwd: root,
    detached: true,
    stdio: "ignore",
    env: { ...process.env, LANEKEEPER_DAEMON: "1" },
  });
  child.unref();
  return child;
}

/**
 * Calls a daemon method for the repository containing `cwd`. With `spawn`, a missing daemon is started and
 * the call retried until the deadline; without it, an absent daemon fails immediately.
 */
export async function callDaemon<M extends IpcMethod>(
  cwd: string,
  method: M,
  params: IpcParamsOf<M>,
  opts: CallOptions = {},
): Promise<IpcResultOf<M>> {
  const deadline = Date.now() + (opts.timeoutMs ?? 10_000);
  let commonDir: string;
  let root: string;
  try {
    ({ root, commonDir } = findRepoFast(cwd) ?? (await repoLocation(cwd)));
  } catch (err) {
    throw new DaemonUnavailable(`not a git repository: ${err instanceof Error ? err.message : String(err)}`);
  }
  const paths = daemonPaths(commonDir);
  let spawned = false;
  let exited: string | null = null;
  for (;;) {
    try {
      // Re-read on every attempt: a daemon this call started records its socket once it is listening.
      return (await once(daemonSocket(paths), method, params, deadline)) as IpcResultOf<M>;
    } catch (err) {
      if (!(err instanceof DaemonUnavailable) || !opts.spawn || Date.now() >= deadline) throw err;
      if (exited) throw new DaemonUnavailable(`${exited}; see lk daemon logs`);
      if (!spawned) {
        spawned = true;
        const child = opts.spawn(root);
        child?.once("exit", (code, signal) => {
          // Another daemon won a start at the same moment: it is the one to wait for.
          if (code === DAEMON_ALREADY_RUNNING_EXIT) return;
          exited = `the daemon exited during start-up (${signal ?? `code ${code}`})`;
        });
      }
      await sleep(Math.min(100, Math.max(1, deadline - Date.now())));
    }
  }
}

/**
 * Asks the repository's daemon to shut down and waits (up to 5 s) until it has let go of its pid and lock files,
 * so a command that starts a daemon right after finds the way clear. On Windows the old process holds its files
 * for a moment after answering; a daemon started in that gap exits during start-up. Returns false when no daemon
 * was running.
 */
export async function stopDaemon(cwd: string): Promise<boolean> {
  try {
    await callDaemon(cwd, "shutdown", {}, { timeoutMs: 2000 });
  } catch (err) {
    if (err instanceof DaemonUnavailable) return false;
    throw err;
  }
  const { commonDir } = findRepoFast(cwd) ?? (await repoLocation(cwd));
  const { pidFile, lockFile } = daemonPaths(commonDir);
  for (let i = 0; i < 50 && (existsSync(pidFile) || existsSync(lockFile)); i++) await sleep(100);
  return true;
}
