import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitError, gitOut, runGit } from "./exec.js";

export interface Snapshot {
  /** Commit whose tree is the exact working-tree content (ignoring ignored files). Dangling unless clean. */
  commit: string;
  tree: string;
  /** True when the working tree equals HEAD; then `commit` is HEAD itself. */
  clean: boolean;
}

/**
 * Snapshot a worktree's current content (tracked + untracked, honoring .gitignore) as a dangling commit, without
 * touching the user's index, stash or refs (PLAN §7): a temporary index file is populated with `read-tree HEAD`
 * + `add -A`, written with `write-tree`, then `commit-tree` creates an unreferenced commit with HEAD as parent.
 */
export async function snapshotWorktree(worktree: string): Promise<Snapshot> {
  const head = await gitOut(["rev-parse", "--verify", "-q", "HEAD"], { cwd: worktree }).catch(
    (e: unknown) => {
      if (e instanceof GitError) return null; // unborn branch
      throw e;
    },
  );
  const tmp = await mkdtemp(join(tmpdir(), "lk-index-"));
  const indexFile = join(tmp, "index");
  const env = { GIT_INDEX_FILE: indexFile };
  try {
    if (head) await runGit(["read-tree", head], { cwd: worktree, env });
    await runGit(["add", "-A", "--", "."], { cwd: worktree, env, timeoutMs: 120_000 });
    const tree = await gitOut(["write-tree"], { cwd: worktree, env });
    if (head) {
      const headTree = await gitOut(["rev-parse", `${head}^{tree}`], { cwd: worktree });
      if (headTree === tree) return { commit: head, tree, clean: true };
    }
    const parentArgs = head ? ["-p", head] : [];
    const commit = await gitOut(
      ["commit-tree", tree, ...parentArgs, "-m", "lanekeeper snapshot (temporary)"],
      {
        cwd: worktree,
        env: {
          GIT_AUTHOR_NAME: "lanekeeper",
          GIT_AUTHOR_EMAIL: "snapshot@lanekeeper.local",
          GIT_COMMITTER_NAME: "lanekeeper",
          GIT_COMMITTER_EMAIL: "snapshot@lanekeeper.local",
        },
      },
    );
    return { commit, tree, clean: false };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
