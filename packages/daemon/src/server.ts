import {
  chmodSync,
  closeSync,
  existsSync,
  type FSWatcher,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { relative, sep } from "node:path";
import { gitCommonDir, isSkippedPath, setParseErrorHandler } from "@lanekeeper/analysis";
import {
  type IpcMethod,
  IpcParams,
  JSONRPC_VERSION,
  parseDuration,
  RPC_ERRORS,
  type RpcError,
  RpcRequestSchema,
  type RpcResponse,
} from "@lanekeeper/protocol";
import { Engine, type LaneLabels, type StatusResult } from "./engine.ts";
import { rotatingLog } from "./log.ts";
import { type DaemonPaths, daemonPaths } from "./paths.ts";
import { startTeamSync, type TeamSync, teamSyncMode } from "./team.ts";

export interface DaemonOptions {
  repoRoot: string;
  /** Shut down after this long without requests or file activity (default 30 min). */
  idleMs?: number;
  /** Worktree / base-ref polling interval (default 5 s). */
  pollMs?: number;
  /** How often teammates' pushed branches are re-read (ms); default 30 s. */
  pushedPollMs?: number;
  /** Watcher debounce (default 150 ms). */
  debounceMs?: number;
  /** Exit when RSS exceeds this; the next client call restarts the daemon (default 800 MB). */
  maxRssBytes?: number;
  machineId?: string;
  /** Reported to the team room (lk's version). */
  clientVersion?: string;
}

export interface RunningDaemon {
  engine: Engine;
  paths: DaemonPaths;
  /** Resolves when the initial index and lane analysis are done. */
  ready: Promise<void>;
  /** Resolves after the daemon has shut down (idle, shutdown request, memory cap, or close()). */
  closed: Promise<void>;
  close(): Promise<void>;
}

/**
 * Errors Windows gives for a file the previous daemon is still letting go of: deleted while a handle is open, the
 * name stays taken ("delete pending") for a moment after that process answered. Waited out, not fatal.
 */
const TRANSIENT_FILE_ERRORS = new Set(["EPERM", "EACCES", "EBUSY"]);
/** How long start-up waits out those errors. */
const LOCK_WAIT_MS = 2000;

/** The file calls the lock makes, narrowed so tests can stand in for them. */
export interface LockFs {
  openSync(path: string, flags: string, mode: number): number;
  writeFileSync(fd: number, data: string): void;
  closeSync(fd: number): void;
  readFileSync(path: string, encoding: "utf8"): string;
  rmSync(path: string, options: { force: boolean }): void;
}

const lockFs: LockFs = { openSync, writeFileSync, closeSync, readFileSync, rmSync };

/** Blocks this thread for `ms` (start-up only, before anything else runs). */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Exclusive start-up lock holding the owner's pid; a lock left by a dead process is taken over. Windows' transient
 * errors on the lock file are retried for up to `waitMs`. `fs` is swapped in tests.
 */
export function acquireLock(
  lockFile: string,
  repoRoot: string,
  fs: LockFs = lockFs,
  waitMs = LOCK_WAIT_MS,
): void {
  const deadline = Date.now() + waitMs;
  const transient = (err: unknown) =>
    TRANSIENT_FILE_ERRORS.has((err as NodeJS.ErrnoException).code ?? "") && Date.now() < deadline;
  let takeovers = 0;
  for (;;) {
    try {
      const fd = fs.openSync(lockFile, "wx", 0o600);
      fs.writeFileSync(fd, `${process.pid}\n`);
      fs.closeSync(fd);
      return;
    } catch (err) {
      if (transient(err)) {
        sleepSync(50);
        continue;
      }
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (takeovers++ >= 2) throw new Error(`could not acquire ${lockFile}`);
      const pid = Number(fs.readFileSync(lockFile, "utf8").trim());
      if (pid > 0 && pidAlive(pid))
        throw new Error(`a Lanekeeper daemon is already running for ${repoRoot} (pid ${pid})`);
      try {
        fs.rmSync(lockFile, { force: true });
      } catch (rmErr) {
        if (!transient(rmErr)) throw rmErr;
        sleepSync(50);
      }
    }
  }
}

/**
 * Whether a process is alive. A zombie isn't: in a container without an init process (Docker without `--init`,
 * dev containers, act) a killed daemon is never reaped, and signal 0 still reaches it, so its lock would block
 * every new daemon. Linux reports the state in /proc; elsewhere the parent (launchd, init) reaps it.
 */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // "pid (comm) state ...": comm may hold spaces and parentheses, so the state follows the last ")".
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch (err) {
    // On Linux a missing entry means it exited just now; elsewhere there is no /proc and signal 0 is the answer.
    return !(process.platform === "linux" && (err as NodeJS.ErrnoException).code === "ENOENT");
  }
}

// Methods that answer from analysis results, so they wait for the initial index. Audit, usage and policyTest
// read the store or evaluate pure data — they don't block on it — so the Stop hook can ingest usage even
// while a large repo is still indexing (the hook's 250 ms deadline wouldn't survive otherwise).
const NEEDS_ANALYSIS = new Set<IpcMethod>([
  "status",
  "checkEdit",
  "recordEdit",
  "clashes",
  "explain",
  "touching",
  "triage",
  "symbols",
  "coChanges",
  "repair",
  "repairCheck",
  "mergePlan",
]);

class RpcFailure extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** Starts the per-repository daemon in this process. Rejects if one is already serving the repository. */

type Result<K extends keyof Engine> = Engine[K] extends (...args: never[]) => infer R ? Awaited<R> : never;

/** What each daemon method returns; the handler map below must produce exactly these. */
export interface IpcResults {
  ping: { pong: true; pid: number; repoRoot: string };
  status: StatusResult;
  checkEdit: Result<"checkEdit">;
  recordEdit: Result<"recordEdit">;
  /** The session, and the status a new session is briefed with (one round trip for the hook). */
  sessionStart: { session: Result<"sessionStart">; status: StatusResult };
  sessionEnd: { ok: true };
  policyTest: Result<"policyTest">;
  auditVerify: Result<"auditVerify">;
  auditExport: { events: Result<"auditEvents"> };
  sessionIntent: Result<"sessionIntent">;
  claim: Result<"claim">;
  release: { released: number };
  listClaims: Result<"listClaims">;
  clashes: { clashes: Result<"clashes">; labels: LaneLabels };
  ack: { ok: boolean };
  explain: Result<"explain">;
  triage: Result<"triage">;
  symbols: Result<"symbols">;
  coChanges: Result<"coChanges">;
  repair: Result<"repair">;
  repairCheck: Result<"repairCheck">;
  touching: Result<"touching">;
  suppress: { ok: boolean };
  mergePlan: Result<"mergePlan">;
  reindex: { ok: true };
  syncStatus: ReturnType<TeamSync["status"]>;
  usage: Result<"usageReport">;
  ingestUsage: { ok: true };
  reportUsage: ReturnType<Engine["reportUsage"]>;
  importUsage: ReturnType<Engine["importUsage"]>;
  shutdown: { ok: true };
}
export type IpcResultOf<M extends IpcMethod> = IpcResults[M];

export async function startDaemon(opts: DaemonOptions): Promise<RunningDaemon> {
  const commonDir = await gitCommonDir(opts.repoRoot);
  const paths = daemonPaths(commonDir);
  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  const log = rotatingLog(paths.logFile);
  setParseErrorHandler((path, err) =>
    log(`parse ${path}: ${err instanceof Error ? err.message : String(err)}`),
  );

  // The lock decides who serves this repository; only its holder may touch the socket or pid file.
  acquireLock(paths.lockFile, opts.repoRoot);
  // A record left by a daemon that was killed names a dead socket; callers fall back to the computed path until
  // this daemon records its own.
  rmSync(paths.endpointFile, { force: true });
  if (process.platform !== "win32" && existsSync(paths.socket)) rmSync(paths.socket, { force: true });

  let engine: Engine;
  try {
    engine = await Engine.open({
      repoRoot: opts.repoRoot,
      ...(opts.machineId ? { machineId: opts.machineId } : {}),
      log,
    });
  } catch (err) {
    rmSync(paths.lockFile, { force: true });
    throw err;
  }
  const teamOpts = {
    commonDir,
    machineId: engine.machineId,
    clientVersion: opts.clientVersion ?? "0.0.0",
    log,
  };
  let team = startTeamSync(engine, teamOpts);
  // A pulled sync key or `sync` setting takes effect without a restart: team sync starts again with it.
  const teamCheck = setInterval(() => {
    try {
      const mode = teamSyncMode(engine.repoRoot);
      if (mode === null || mode === team.mode) return;
      log("sync: the sync settings or key changed; starting team sync again");
      team.stop();
      team = startTeamSync(engine, teamOpts);
    } catch (err) {
      // Fail open: local warnings keep working whatever happens to sync.
      log(`sync: could not restart team sync: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, 30_000);
  teamCheck.unref();
  // daemon.idleTimeout in .lanekeeper/config.yml (read once at start; a running daemon keeps its timeout).
  const idleMs = opts.idleMs ?? parseDuration(engine.config.daemon.idleTimeout);
  const pollMs = opts.pollMs ?? 5_000;
  const debounceMs = opts.debounceMs ?? 150;
  const maxRss = opts.maxRssBytes ?? 800 * 1024 * 1024;

  let lastActivity = Date.now();
  const activity = () => {
    lastActivity = Date.now();
  };

  let closing = false;
  // Teammates' pushed branches are picked first so the first analysis already compares them (ADR 0036).
  const ready = engine
    .pushedRefsIfMoved()
    .then((refs) => (refs === null ? false : engine.serial(() => engine.pickPushed(refs))))
    .catch((err: unknown) => log(`pushed branches: ${String(err)}`))
    .then(() => engine.refresh())
    .catch((err: unknown) => log(`initial analysis failed: ${String(err)}`));

  // ---- watcher
  const watchers = new Map<string, FSWatcher>();
  const dirty = new Set<string>();
  let debounce: NodeJS.Timeout | null = null;
  const flush = () => {
    debounce = null;
    const lanes = [...dirty];
    dirty.clear();
    if (closing) return;
    void engine.refresh(lanes).catch((err: unknown) => log(`refresh failed: ${String(err)}`));
  };
  const syncWatchers = () => {
    if (closing) return;
    const wanted = new Set(engine.worktreePaths());
    for (const [path, w] of watchers) {
      if (!wanted.has(path)) {
        w.close();
        watchers.delete(path);
      }
    }
    for (const path of wanted) {
      if (watchers.has(path)) continue;
      try {
        const w = watch(path, { recursive: true }, (_event, filename) => {
          if (!filename) return;
          const rel = filename.toString().split(sep).join("/");
          if (rel === ".git" || rel.startsWith(".git/") || isSkippedPath(rel)) return;
          const lane = engine.laneFor(path);
          if (!lane) return;
          activity();
          dirty.add(lane.id);
          if (debounce) clearTimeout(debounce);
          debounce = setTimeout(flush, debounceMs);
        });
        w.on("error", (err) => log(`watcher ${relative(opts.repoRoot, path) || "."}: ${String(err)}`));
        watchers.set(path, w);
      } catch (err) {
        log(`cannot watch ${path}: ${String(err)}`);
      }
    }
  };
  syncWatchers();

  // ---- RPC
  const handlers: { [M in IpcMethod]: (params: never) => IpcResults[M] | Promise<IpcResults[M]> } = {
    ping: () => ({ pong: true as const, pid: process.pid, repoRoot: opts.repoRoot }),
    status: async (p: { cwd?: string; refresh?: boolean }) => {
      if (p?.refresh) await engine.refresh();
      return engine.status(p?.cwd);
    },
    checkEdit: async (p: Parameters<Engine["checkEdit"]>[0]) => {
      return engine.checkEdit(p);
    },
    policyTest: (p: Parameters<Engine["policyTest"]>[0]) => engine.policyTest(p),
    auditVerify: () => engine.auditVerify(),
    auditExport: (p: { afterSeq?: number }) => ({ events: engine.auditEvents(p.afterSeq) }),
    recordEdit: async (p: Parameters<Engine["recordEdit"]>[0]) => {
      return engine.recordEdit(p);
    },
    sessionStart: (p: Parameters<Engine["sessionStart"]>[0]) => ({
      session: engine.sessionStart(p),
      status: engine.status(p.cwd),
    }),
    sessionEnd: (p: Parameters<Engine["sessionEnd"]>[0]) => {
      engine.sessionEnd(p);
      return { ok: true as const };
    },
    sessionIntent: (p: Parameters<Engine["sessionIntent"]>[0]) => engine.sessionIntent(p),
    claim: (p: Parameters<Engine["claim"]>[0]) => engine.claim(p),
    release: (p: Parameters<Engine["release"]>[0]) => ({ released: engine.release(p) }),
    listClaims: () => engine.listClaims(),
    clashes: async (p: Parameters<Engine["clashes"]>[0] & { refresh?: boolean }) => {
      if (p.refresh) await engine.refresh();
      return { clashes: engine.clashes(p), labels: engine.labels() };
    },
    ack: (p: { clashId: string }) => ({ ok: engine.ack(p.clashId) }),
    explain: (p: { clashId: string }) => engine.explain(p.clashId),
    touching: (p: Parameters<Engine["touching"]>[0]) => engine.touching(p),
    triage: (p: { cwd: string }) => engine.triage(p),
    symbols: (p: Parameters<Engine["symbols"]>[0]) => engine.symbols(p),
    coChanges: (p: Parameters<Engine["coChanges"]>[0]) => engine.coChanges(p),
    repair: (p: Parameters<Engine["repair"]>[0]) => engine.repair(p),
    repairCheck: (p: Parameters<Engine["repairCheck"]>[0]) => engine.repairCheck(p),
    suppress: (p: { clashId: string }) => ({ ok: engine.suppress(p.clashId) }),
    mergePlan: async () => {
      return engine.mergePlan();
    },
    reindex: () => engine.reindex().then(() => ({ ok: true as const })),
    syncStatus: () => team.status(),
    usage: (p: { by?: "agent" | "lane" | "day" | "model" | "session" }) => engine.usageReport(p.by),
    reportUsage: (p: Parameters<Engine["reportUsage"]>[0]) => engine.reportUsage(p),
    importUsage: (p: Parameters<Engine["importUsage"]>[0]) => engine.importUsage(p),
    ingestUsage: (p: Parameters<Engine["ingestUsage"]>[0]) => {
      engine.ingestUsage(p);
      return { ok: true as const };
    },
    shutdown: () => {
      setImmediate(() => void close());
      return { ok: true as const };
    },
  };

  const respond = (sock: Socket, res: RpcResponse) => {
    if (!sock.destroyed) sock.write(`${JSON.stringify(res)}\n`);
  };

  let inflight = 0;
  const handleLine = async (sock: Socket, line: string) => {
    activity();
    inflight++;
    let id: number | string | null = null;
    try {
      const raw = JSON.parse(line) as unknown;
      const req = RpcRequestSchema.safeParse(raw);
      if (!req.success) throw new RpcFailure(RPC_ERRORS.invalidRequest, "invalid request");
      id = req.data.id;
      const method = req.data.method as IpcMethod;
      if (!Object.hasOwn(handlers, method))
        throw new RpcFailure(RPC_ERRORS.methodNotFound, `method not found: ${req.data.method}`);
      const params = IpcParams[method].safeParse(req.data.params ?? {});
      if (!params.success) {
        throw new RpcFailure(
          RPC_ERRORS.invalidParams,
          `invalid params: ${params.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`,
        );
      }
      if (NEEDS_ANALYSIS.has(method)) await ready;
      const result = await (handlers[method] as (p: unknown) => unknown)(params.data);
      respond(sock, { jsonrpc: JSONRPC_VERSION, id, result: result ?? null });
    } catch (err) {
      const error: RpcError =
        err instanceof RpcFailure
          ? { code: err.code, message: err.message }
          : err instanceof SyntaxError
            ? { code: RPC_ERRORS.parse, message: "parse error" }
            : (err as { code?: string }).code === "NO_LANE"
              ? { code: RPC_ERRORS.noLane, message: (err as Error).message }
              : { code: RPC_ERRORS.internal, message: err instanceof Error ? err.message : String(err) };
      if (error.code === RPC_ERRORS.internal) log(`rpc error: ${error.message}`);
      respond(sock, { jsonrpc: JSONRPC_VERSION, id, error });
    } finally {
      inflight--;
    }
  };

  const connections = new Set<Socket>();
  const server: Server = createServer((sock) => {
    if (closing) {
      sock.destroy();
      return;
    }
    connections.add(sock);
    sock.on("close", () => connections.delete(sock));
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      buf += chunk;
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) void handleLine(sock, line);
      }
    });
    sock.on("error", () => sock.destroy());
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", (err: NodeJS.ErrnoException) =>
      reject(
        err.code === "EADDRINUSE"
          ? new Error(`a Lanekeeper daemon is already running for ${opts.repoRoot}`)
          : err,
      ),
    );
    server.listen(paths.socket, () => resolve());
  });
  if (process.platform !== "win32") chmodSync(paths.socket, 0o600);
  writeFileSync(paths.endpointFile, `${paths.socket}\n`, { mode: 0o600 });
  writeFileSync(paths.pidFile, `${process.pid}\n`, { mode: 0o600 });
  log(`daemon started pid=${process.pid} repo=${opts.repoRoot}`);

  // ---- housekeeping: new worktrees, moved base, idle shutdown, memory cap
  const poll = setInterval(
    () => {
      if (Date.now() - lastActivity > idleMs) {
        log("idle timeout, shutting down");
        void close();
        return;
      }
      if (process.memoryUsage().rss > maxRss) {
        log(`memory cap exceeded (${Math.round(process.memoryUsage().rss / 1e6)} MB), shutting down`);
        void close();
        return;
      }
      if (closing) return;
      // Queued behind refreshes; the refresh it may trigger is queued after it rather than awaited inside it.
      void engine
        .serial(async () => {
          if (closing) return false;
          const lanesBefore = engine.worktreePaths().length;
          await engine.syncWorktrees();
          const baseMoved = await engine.syncBase();
          return baseMoved || engine.worktreePaths().length !== lanesBefore;
        })
        .then((changed) => {
          if (!changed || closing) return;
          syncWatchers();
          return engine.refresh();
        })
        .catch((err: unknown) => log(`poll failed: ${String(err)}`));
    },
    Math.min(pollMs, idleMs),
  );
  poll.unref();

  // ---- teammates' pushed branches (ADR 0036): remote refs only move on fetch or push, so every 30 s is plenty. The
  // refs are read outside the serial queue; it is entered only when the pick may have changed.
  const pushedPoll = setInterval(() => {
    if (closing) return;
    void engine
      .pushedRefsIfMoved()
      .then((refs) => (refs === null || closing ? false : engine.serial(() => engine.pickPushed(refs))))
      .then((changed) => {
        if (changed && !closing) return engine.refresh();
      })
      .catch((err: unknown) => log(`pushed branches: ${String(err)}`));
  }, opts.pushedPollMs ?? 30_000);
  pushedPoll.unref();

  let resolveClosed!: () => void;
  const closed = new Promise<void>((r) => {
    resolveClosed = r;
  });
  let closingPromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closingPromise ??= (async () => {
      closing = true;
      clearInterval(poll);
      clearInterval(pushedPoll);
      clearInterval(teamCheck);
      if (debounce) clearTimeout(debounce);
      for (const w of watchers.values()) w.close();
      const stopped = new Promise<void>((r) => server.close(() => r()));
      // Let requests already running finish (bounded), then drop idle or stalled connections.
      for (let i = 0; i < 60 && inflight > 0; i++) await new Promise((r) => setTimeout(r, 50));
      for (const sock of connections) sock.destroy();
      await stopped;
      team.stop();
      await engine.idle();
      rmSync(paths.pidFile, { force: true });
      rmSync(paths.endpointFile, { force: true });
      if (process.platform !== "win32") rmSync(paths.socket, { force: true });
      rmSync(paths.lockFile, { force: true });
      engine.close();
      log("daemon stopped");
      resolveClosed();
    })();
    return closingPromise;
  };

  return { engine, paths, ready: ready.then(() => undefined), closed, close };
}
