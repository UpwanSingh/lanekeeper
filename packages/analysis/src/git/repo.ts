import { isAbsolute, resolve } from "node:path";
import { repoIdFromCommonDir, repoIdFromRemote } from "@lanekeeper/protocol";
import { GitError, gitOut } from "./exec.js";

function abs(cwd: string, p: string): string {
  return isAbsolute(p) ? resolve(p) : resolve(cwd, p);
}

/** Top-level directory of the worktree containing `cwd`. */
export async function repoRoot(cwd: string): Promise<string> {
  return abs(cwd, await gitOut(["rev-parse", "--show-toplevel"], { cwd }));
}

/** The git common dir (shared by all worktrees), absolute. */
export async function gitCommonDir(cwd: string): Promise<string> {
  return abs(cwd, await gitOut(["rev-parse", "--git-common-dir"], { cwd }));
}

/** This worktree's own git dir (for linked worktrees: `<common>/worktrees/<name>`), absolute. */
export async function gitDir(cwd: string): Promise<string> {
  return abs(cwd, await gitOut(["rev-parse", "--absolute-git-dir"], { cwd }));
}

export interface WorktreeInfo {
  path: string;
  head: string | null;
  /** Short branch name (`feat/x`), or null when detached/bare. */
  branch: string | null;
  isMain: boolean;
  bare: boolean;
  detached: boolean;
  /** Lock reason ("" when locked without reason), or null when not locked. */
  locked: string | null;
  prunable: string | null;
}

/** Parse `git worktree list --porcelain`. */
export function parseWorktreeList(porcelain: string): WorktreeInfo[] {
  const out: WorktreeInfo[] = [];
  let cur: WorktreeInfo | null = null;
  for (const line of porcelain.split("\n")) {
    if (line === "") {
      if (cur) out.push(cur);
      cur = null;
      continue;
    }
    const sp = line.indexOf(" ");
    const key = sp === -1 ? line : line.slice(0, sp);
    const value = sp === -1 ? "" : line.slice(sp + 1);
    if (key === "worktree") {
      cur = {
        path: value,
        head: null,
        branch: null,
        isMain: out.length === 0,
        bare: false,
        detached: false,
        locked: null,
        prunable: null,
      };
      continue;
    }
    if (!cur) continue;
    switch (key) {
      case "HEAD":
        cur.head = value;
        break;
      case "branch":
        cur.branch = value.replace(/^refs\/heads\//, "");
        break;
      case "bare":
        cur.bare = true;
        break;
      case "detached":
        cur.detached = true;
        break;
      case "locked":
        cur.locked = value;
        break;
      case "prunable":
        cur.prunable = value;
        break;
      default:
        break;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export async function listWorktrees(cwd: string): Promise<WorktreeInfo[]> {
  const raw = await gitOut(["worktree", "list", "--porcelain"], { cwd });
  return parseWorktreeList(raw).map((w) => ({ ...w, path: resolve(w.path) }));
}

async function refExists(cwd: string, ref: string): Promise<boolean> {
  try {
    await gitOut(["rev-parse", "--verify", "-q", `${ref}^{commit}`], { cwd });
    return true;
  } catch (e) {
    if (e instanceof GitError && e.code !== null) return false;
    throw e;
  }
}

/**
 * Default base ref (PLAN §7): configured override → `origin/HEAD` target → `origin/main` → `origin/master` →
 * `main` → `master`. Throws if none resolves.
 */
export async function defaultBase(cwd: string, override?: string): Promise<string> {
  if (override && override !== "auto") {
    if (await refExists(cwd, override)) return override;
    throw new GitError(
      ["rev-parse", override],
      1,
      "",
      `configured base ref ${JSON.stringify(override)} does not exist`,
    );
  }
  try {
    const sym = await gitOut(["symbolic-ref", "-q", "refs/remotes/origin/HEAD"], { cwd });
    const short = sym.replace(/^refs\/remotes\//, "");
    if (short && (await refExists(cwd, short))) return short;
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
  }
  for (const cand of ["origin/main", "origin/master", "main", "master"]) {
    if (await refExists(cwd, cand)) return cand;
  }
  throw new GitError(
    ["symbolic-ref", "refs/remotes/origin/HEAD"],
    1,
    "",
    "cannot determine base branch; set `base` in .lanekeeper/config.yml",
  );
}

export async function mergeBase(cwd: string, a: string, b: string): Promise<string> {
  return gitOut(["merge-base", a, b], { cwd });
}

export async function revParse(cwd: string, ref: string): Promise<string> {
  return gitOut(["rev-parse", "--verify", `${ref}^{commit}`], { cwd });
}

/** Stable repo id: sha256(normalized origin URL), else `local:<sha256(common dir)>` (PLAN §6). */
export async function resolveRepoId(cwd: string): Promise<string> {
  try {
    const url = await gitOut(["remote", "get-url", "origin"], { cwd });
    if (url) return repoIdFromRemote(url);
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
  }
  return repoIdFromCommonDir(await gitCommonDir(cwd));
}
