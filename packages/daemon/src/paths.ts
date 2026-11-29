import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { realPath } from "@lanekeeper/analysis/git";
import { hex16 } from "@lanekeeper/protocol/hash";

export interface DaemonPaths {
  stateDir: string;
  socket: string;
  pidFile: string;
  lockFile: string;
  logFile: string;
  /** Where the running daemon records the socket it listens on (see daemonSocket). */
  endpointFile: string;
}

/** Unix socket paths are limited to ~104 bytes on macOS, so long state dirs fall back to a short path. */
const MAX_SOCKET_PATH = 100;

/**
 * A short socket directory only this user can enter ($XDG_RUNTIME_DIR, else <tmp>/lanekeeper-<uid>). Refuses
 * a directory someone else created or loosened, since a socket there could be hijacked.
 */
function privateSocketDir(): string {
  const uid = process.getuid?.() ?? 0;
  const dir = join(process.env.XDG_RUNTIME_DIR || tmpdir(), `lanekeeper-${uid}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== uid || (st.mode & 0o077) !== 0) {
    throw new Error(
      `refusing to use ${dir} for the daemon socket: not a private directory owned by this user`,
    );
  }
  return dir;
}

/** This user's Lanekeeper directory (credentials, the pipe key): `$LANEKEEPER_HOME`, else `~/.lanekeeper`. */
export function lanekeeperHome(): string {
  return process.env.LANEKEEPER_HOME ?? join(homedir(), ".lanekeeper");
}

/**
 * A random key only this user can read (in the user's profile, created once), mixed into the Windows pipe name.
 * Named pipes are global on Windows: a name derived from the repository path alone could be created first by
 * another user on the same machine, who would then receive this user's hook traffic.
 */
export function pipeKey(): string {
  const file = join(lanekeeperHome(), "pipe.key");
  const read = () => {
    const key = readFileSync(file, "utf8").trim();
    if (!/^[0-9a-f]{64}$/.test(key)) throw new Error(`${file} is damaged; delete it and run lk again`);
    return key;
  };
  try {
    return read();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // The global Web Crypto, not node:crypto: this module is in the hook bundle, which runs on every agent tool
  // call, and importing node:crypto adds about 2 ms to every start-up for a key made once per user.
  const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
  try {
    writeFileSync(file, `${key}\n`, { mode: 0o600, flag: "wx" });
  } catch (err) {
    // Another process created it first: use theirs.
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  return read();
}

/** One daemon per repository, keyed by the git common dir shared by all its worktrees. */
export function daemonPaths(gitCommonDir: string, platform = process.platform): DaemonPaths {
  // Canonical path, so every caller (CLI, hooks, server) derives the same socket however it found the repo.
  const commonDir = existsSync(gitCommonDir) ? realPath(gitCommonDir) : gitCommonDir;
  const stateDir = join(commonDir, "lanekeeper");
  const key = hex16(commonDir);
  let socket = join(stateDir, "daemon.sock");
  if (platform === "win32") socket = `\\\\.\\pipe\\lanekeeper-${hex16(`${pipeKey()}\n${commonDir}`)}`;
  else if (socket.length > MAX_SOCKET_PATH) socket = join(privateSocketDir(), `${key}.sock`);
  return {
    stateDir,
    socket,
    pidFile: join(stateDir, "daemon.pid"),
    lockFile: join(stateDir, "daemon.lock"),
    logFile: join(stateDir, "daemon.log"),
    endpointFile: join(stateDir, "daemon.endpoint"),
  };
}

/**
 * The socket to connect to. A long repository path puts the socket in a directory chosen from the environment
 * ($XDG_RUNTIME_DIR, $TMPDIR), and callers don't share one: an MCP client may start the server (and so the daemon)
 * with a minimal environment. So the daemon records the socket it bound, and callers use that record when there is
 * one. On Windows the pipe name doesn't depend on the environment, and the record (in `.git`, which other users
 * may be able to write) is never trusted.
 */
export function daemonSocket(paths: DaemonPaths, platform = process.platform): string {
  if (platform === "win32") return paths.socket;
  try {
    const recorded = readFileSync(paths.endpointFile, "utf8").trim();
    if (recorded) return recorded;
  } catch (err) {
    // No record: no daemon has finished starting, or it has stopped. Anything else is a real failure.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  return paths.socket;
}
