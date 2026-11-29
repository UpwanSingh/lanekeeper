import { execFile } from "node:child_process";

export class GitError extends Error {
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly stderr: string;

  constructor(message: string, args: readonly string[], exitCode: number | null, stderr: string) {
    super(message);
    this.name = "GitError";
    this.args = args;
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

export interface RunGitOptions {
  cwd: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  /** Exit codes treated as success (default [0]). */
  okCodes?: number[];
}

export interface GitResult {
  stdout: string;
  exitCode: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;

// Settings applied to every call: never quote non-ASCII paths, no color (diff commands also pass
// --no-color, since color.diff overrides color.ui), stable C locale, and no optional locks so Lanekeeper's read-only calls never contend with an
// agent's own git commands.
export const BASE_ARGS = ["-c", "core.quotepath=off", "-c", "color.ui=false"];
const BASE_ENV = { LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };

// Variables that relocate the repository, index or object store. Inherited from a calling git hook they
// would silently redirect every call away from `cwd`, so they are always dropped.
const REPO_ENV_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
  "GIT_LITERAL_PATHSPECS",
  "GIT_GLOB_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
  "GIT_EXTERNAL_DIFF",
  "GIT_DIFF_OPTS",
];

const inheritedEnv: NodeJS.ProcessEnv = { ...process.env, ...BASE_ENV };
for (const key of REPO_ENV_VARS) delete inheritedEnv[key];

/** Environment for git processes started with `spawn` (same sanitising as runGit). */
export function spawnEnv(): NodeJS.ProcessEnv {
  return inheritedEnv;
}

function childEnv(extra: Record<string, string> | undefined): NodeJS.ProcessEnv {
  return extra ? { ...inheritedEnv, ...extra } : inheritedEnv;
}

/** Throws for a ref that git would parse as an option (e.g. "--output=…"). */
export function assertRef(ref: string): string {
  if (ref === "" || ref.startsWith("-")) {
    throw new GitError(`Invalid ref "${ref}"`, [], null, "");
  }
  return ref;
}

export function runGit(args: readonly string[], opts: RunGitOptions): Promise<GitResult> {
  const okCodes = opts.okCodes ?? [0];
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [...BASE_ARGS, ...args],
      {
        cwd: opts.cwd,
        env: childEnv(opts.env),
        timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxBuffer: 256 * 1024 * 1024,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        const exitCode = err ? (typeof err.code === "number" ? err.code : null) : 0;
        if (exitCode !== null && okCodes.includes(exitCode)) {
          resolve({ stdout, exitCode });
          return;
        }
        const code = err?.code;
        const reason =
          code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
            ? "produced too much output"
            : err?.killed
              ? "timed out"
              : `exited with ${exitCode ?? code}`;
        reject(new GitError(`git ${args[0]} ${reason}: ${stderr.trim()}`, args, exitCode, stderr));
      },
    );
  });
}

export async function git(args: readonly string[], opts: RunGitOptions): Promise<string> {
  return (await runGit(args, opts)).stdout;
}

/** Single-line output (a ref, oid or path) with the trailing newline removed. */
export async function gitLine(args: readonly string[], opts: RunGitOptions): Promise<string> {
  return (await runGit(args, opts)).stdout.trim();
}
