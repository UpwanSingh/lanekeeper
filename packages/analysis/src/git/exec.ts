import { execFile } from "node:child_process";

export interface RunGitOptions {
  cwd: string;
  /** Hard timeout; the git process is killed and a GitError thrown. Default 10 s. */
  timeoutMs?: number;
  /** Extra environment variables (merged over the safe defaults). */
  env?: Record<string, string>;
  /** Treat these exit codes as success (e.g. merge-tree returns 1 on conflicts). */
  okCodes?: readonly number[];
  /** Return a Buffer for stdout instead of a UTF-8 string. */
  binary?: boolean;
  /** Data written to the child's stdin; stdin is closed afterwards. Pass `"keep-open"` only in tests. */
  stdin?: string | Buffer | "keep-open";
}

export interface GitResult<T extends string | Buffer = string> {
  stdout: T;
  stderr: string;
  code: number;
}

export class GitError extends Error {
  constructor(
    public readonly args: readonly string[],
    public readonly code: number | null,
    public readonly stderr: string,
    message?: string,
  ) {
    super(message ?? `git ${args.join(" ")} failed (exit ${code ?? "signal"}): ${stderr.trim()}`);
    this.name = "GitError";
  }
}

/**
 * Baseline flags for every git invocation (PLAN §7): stable path quoting, C locale, and no optional locks so we
 * never contend with an agent's own git commands on the index.
 */
const BASE_ARGS = ["-c", "core.quotepath=off", "-c", "color.ui=never"];
const BASE_ENV = { LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };

export const DEFAULT_TIMEOUT_MS = 10_000;

export function runGit(
  args: readonly string[],
  opts: RunGitOptions & { binary: true },
): Promise<GitResult<Buffer>>;
export function runGit(args: readonly string[], opts: RunGitOptions): Promise<GitResult<string>>;
export function runGit(args: readonly string[], opts: RunGitOptions): Promise<GitResult<string | Buffer>> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const okCodes = opts.okCodes ?? [0];
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      [...BASE_ARGS, ...args],
      {
        cwd: opts.cwd,
        env: { ...process.env, ...BASE_ENV, ...opts.env },
        maxBuffer: 256 * 1024 * 1024,
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        encoding: opts.binary ? "buffer" : "utf8",
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const stderrText = typeof stderr === "string" ? stderr : stderr.toString("utf8");
        if (error) {
          const err = error as NodeJS.ErrnoException & {
            code?: number | string;
            killed?: boolean;
            signal?: string;
          };
          if (err.killed || err.signal === "SIGKILL") {
            reject(
              new GitError(args, null, stderrText, `git ${args.join(" ")} timed out after ${timeoutMs} ms`),
            );
            return;
          }
          const code = typeof err.code === "number" ? err.code : null;
          if (code !== null && okCodes.includes(code)) {
            resolve({ stdout, stderr: stderrText, code });
            return;
          }
          if (err.code === "ENOENT") {
            reject(new GitError(args, null, stderrText, "git executable not found on PATH"));
            return;
          }
          reject(new GitError(args, code, stderrText));
          return;
        }
        resolve({ stdout, stderr: stderrText, code: 0 });
      },
    );
    child.on("error", (e) => reject(new GitError(args, null, "", e.message)));
    if (child.stdin) {
      if (opts.stdin === "keep-open") {
        // leave open; the caller expects the process to block (used by the timeout test)
      } else if (opts.stdin !== undefined) {
        child.stdin.end(opts.stdin);
      } else {
        child.stdin.end();
      }
    }
  });
}

/** Convenience: run and return trimmed stdout. */
export async function gitOut(args: readonly string[], opts: RunGitOptions): Promise<string> {
  const r = await runGit(args, opts);
  return r.stdout.replace(/\r?\n$/, "");
}

export interface GitVersion {
  major: number;
  minor: number;
  patch: number;
  raw: string;
}

export async function gitVersion(): Promise<GitVersion> {
  const raw = await gitOut(["--version"], { cwd: process.cwd() });
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(raw);
  if (!m) throw new GitError(["--version"], 0, "", `cannot parse git version from ${JSON.stringify(raw)}`);
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3] ?? 0), raw };
}

/** Lanekeeper requires git ≥ 2.38 for `merge-tree --write-tree`. */
export const MIN_GIT = { major: 2, minor: 38 } as const;

export function gitVersionOk(v: GitVersion): boolean {
  return v.major > MIN_GIT.major || (v.major === MIN_GIT.major && v.minor >= MIN_GIT.minor);
}
