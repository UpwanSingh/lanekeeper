import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hex16 } from "@lanekeeper/protocol/hash";

export interface DaemonPaths {
  stateDir: string;
  socket: string;
  pidFile: string;
  lockFile: string;
  logFile: string;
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

/** One daemon per repository, keyed by the git common dir shared by all its worktrees. */
export function daemonPaths(gitCommonDir: string): DaemonPaths {
  // Canonical path, so every caller (CLI, hooks, server) derives the same socket however it found the repo.
  const commonDir = existsSync(gitCommonDir) ? realpathSync(gitCommonDir) : gitCommonDir;
  const stateDir = join(commonDir, "lanekeeper");
  const key = hex16(commonDir);
  let socket = join(stateDir, "daemon.sock");
  if (process.platform === "win32") socket = `\\\\.\\pipe\\lanekeeper-${key}`;
  else if (socket.length > MAX_SOCKET_PATH) socket = join(privateSocketDir(), `${key}.sock`);
  return {
    stateDir,
    socket,
    pidFile: join(stateDir, "daemon.pid"),
    lockFile: join(stateDir, "daemon.lock"),
    logFile: join(stateDir, "daemon.log"),
  };
}
