import { appendFileSync, existsSync, renameSync, statSync } from "node:fs";

/** Append-only log rotated at `maxBytes`, keeping `files` generations (daemon.log, .1, .2). */
export function rotatingLog(path: string, maxBytes = 5 * 1024 * 1024, files = 3): (msg: string) => void {
  return (msg: string) => {
    try {
      if (existsSync(path) && statSync(path).size > maxBytes) {
        for (let i = files - 1; i >= 1; i--) {
          const from = i === 1 ? path : `${path}.${i - 1}`;
          if (existsSync(from)) renameSync(from, `${path}.${i}`);
        }
      }
      appendFileSync(path, `${new Date().toISOString()} ${msg}\n`, { mode: 0o600 });
    } catch (err) {
      // Logging must never take the daemon down; stderr is the last resort.
      process.stderr.write(`lanekeeper: log write failed: ${String(err)}\n`);
    }
  };
}
