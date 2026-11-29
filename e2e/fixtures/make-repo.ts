// Builds throwaway git repositories with worktrees for tests. Every repo lives in its own temp dir and is
// removed by cleanup(). Commits use a fixed identity and dates so hashes are stable within a run.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const GIT_ENV = {
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.com",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.com",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C",
};

export type Files = Record<string, string>;

export interface Checkout {
  dir: string;
  git(...args: string[]): string;
  write(files: Files): void;
  remove(...paths: string[]): void;
  commit(message: string): string;
}

export interface FixtureRepo extends Checkout {
  /** Adds a worktree at `<tmp>/<name>` on a new branch from `from` (default: main). */
  addWorktree(name: string, opts?: { branch?: string | null; from?: string }): Checkout;
  cleanup(): void;
}

function checkout(dir: string): Checkout {
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      env: { ...process.env, ...GIT_ENV },
      stdio: ["ignore", "pipe", "pipe"],
    }).trimEnd();
  return {
    dir,
    git,
    write(files) {
      for (const [path, content] of Object.entries(files)) {
        const abs = join(dir, path);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content);
      }
    },
    remove(...paths) {
      for (const p of paths) rmSync(join(dir, p), { force: true, recursive: true });
    },
    commit(message) {
      git("add", "-A");
      git("commit", "-q", "--allow-empty", "-m", message);
      return git("rev-parse", "HEAD");
    },
  };
}

/** Creates a repo on branch `main` with `files` committed as the initial commit. */
export function makeRepo(files: Files = { "README.md": "# fixture\n" }): FixtureRepo {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "lk-fixture-")));
  const dir = join(root, "main");
  mkdirSync(dir);
  const main = checkout(dir);
  main.git("init", "-q", "-b", "main");
  main.git("config", "core.autocrlf", "false");
  main.write(files);
  main.commit("initial");
  return {
    ...main,
    addWorktree(name, opts = {}) {
      const path = join(root, name);
      const branch = opts.branch === undefined ? name : opts.branch;
      const from = opts.from ?? "main";
      if (branch === null) main.git("worktree", "add", "-q", "--detach", path, from);
      else main.git("worktree", "add", "-q", "-b", branch, path, from);
      return checkout(path);
    },
    cleanup() {
      // On Windows a daemon that was just told to stop may still hold its database for a while (several seconds
      // on the CI runner, where everything is slow), so removal keeps retrying for up to 15 s there.
      const win = process.platform === "win32";
      rmSync(root, { recursive: true, force: true, maxRetries: win ? 150 : 20, retryDelay: 100 });
    },
  };
}
