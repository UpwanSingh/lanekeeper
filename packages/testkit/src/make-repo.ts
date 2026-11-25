import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

export type FileMap = Record<string, string>;

export interface Worktree {
  /** Absolute path of the worktree. */
  path: string;
  branch: string | null;
  write(files: FileMap): Promise<void>;
  remove(paths: string[]): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  commit(message: string, files?: FileMap): Promise<string>;
  git(args: string[]): Promise<string>;
  head(): Promise<string>;
}

export interface FixtureRepo extends Worktree {
  /** Main worktree path (same as `path`). */
  root: string;
  /** `git rev-parse --git-common-dir`, absolute. */
  commonDir: string;
  /** Add a linked worktree on a new branch forked from `from` (default: current HEAD). */
  addWorktree(name: string, opts?: { branch?: string; from?: string; detach?: boolean }): Promise<Worktree>;
  /** Add a fake `origin` remote pointing at a bare clone so `origin/main` resolves. */
  addOrigin(): Promise<string>;
  /** Snapshot of everything a tool must not touch: index hash, stash list, all refs, config. */
  userStateFingerprint(): Promise<string>;
  cleanup(): Promise<void>;
}

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.com",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.com",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  LC_ALL: "C",
};

export async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileP(
    "git",
    ["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args],
    {
      cwd,
      env: GIT_ENV,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  return stdout.replace(/\n$/, "");
}

async function writeFiles(root: string, files: FileMap): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }
}

function worktreeApi(path: string, branch: string | null): Worktree {
  return {
    path,
    branch,
    write: (files) => writeFiles(path, files),
    remove: async (paths) => {
      for (const p of paths) await rm(join(path, p), { recursive: true, force: true });
    },
    rename: async (from, to) => {
      await git(path, ["mv", from, to]);
    },
    commit: async (message, files) => {
      if (files) await writeFiles(path, files);
      await git(path, ["add", "-A"]);
      await git(path, ["commit", "-q", "--allow-empty", "-m", message]);
      return git(path, ["rev-parse", "HEAD"]);
    },
    git: (args) => git(path, args),
    head: () => git(path, ["rev-parse", "HEAD"]),
  };
}

/**
 * Create a throwaway git repository in a temp dir with an initial commit of `files` on `main`.
 * Returns helpers to add worktrees, write/commit files, and to fingerprint user-visible git state.
 */
export async function makeRepo(files: FileMap = {}, opts: { name?: string } = {}): Promise<FixtureRepo> {
  const base = await mkdtemp(join(tmpdir(), "lk-fixture-"));
  const root = join(base, opts.name ?? "repo");
  await mkdir(root, { recursive: true });
  await git(root, ["init", "-q", "-b", "main"]);
  await git(root, ["config", "user.name", "Fixture"]);
  await git(root, ["config", "user.email", "fixture@example.com"]);
  await writeFiles(root, { ...files });
  await git(root, ["add", "-A"]);
  await git(root, ["commit", "-q", "--allow-empty", "-m", "initial"]);
  const commonDir = join(root, ".git");
  const wt = worktreeApi(root, "main");
  let wtCounter = 0;

  const repo: FixtureRepo = {
    ...wt,
    root,
    commonDir,
    async addWorktree(name, o = {}) {
      wtCounter++;
      const path = join(base, "worktrees", name);
      await mkdir(dirname(path), { recursive: true });
      const from = o.from ?? "HEAD";
      if (o.detach) {
        await git(root, ["worktree", "add", "-q", "--detach", path, from]);
        return worktreeApi(path, null);
      }
      const branch = o.branch ?? `lane/${name.replace(/[^A-Za-z0-9._-]+/g, "-")}-${wtCounter}`;
      await git(root, ["worktree", "add", "-q", "-b", branch, path, from]);
      return worktreeApi(path, branch);
    },
    async addOrigin() {
      const bare = join(base, "origin.git");
      await git(base, ["clone", "-q", "--bare", root, bare]);
      await git(root, ["remote", "add", "origin", bare]);
      await git(root, ["fetch", "-q", "origin"]);
      await git(root, ["remote", "set-head", "origin", "main"]);
      return bare;
    },
    async userStateFingerprint() {
      const index = await readFile(join(commonDir, "index")).catch(() => Buffer.alloc(0));
      const stash = await git(root, ["stash", "list"]);
      const refs = await git(root, ["for-each-ref", "--format=%(refname) %(objectname)"]);
      const head = await git(root, ["symbolic-ref", "-q", "HEAD"]).catch(() => "detached");
      const config = await readFile(join(commonDir, "config"), "utf8");
      return JSON.stringify({ index: index.toString("hex"), stash, refs, head, config });
    },
    async cleanup() {
      await rm(base, { recursive: true, force: true });
    },
  };
  return repo;
}
