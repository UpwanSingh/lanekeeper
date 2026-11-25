import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Hunk } from "@lanekeeper/protocol";
import { GitError, gitOut, runGit } from "./exec.js";

export type FileStatus = "A" | "M" | "D" | "R";

export interface ChangedFile {
  path: string;
  status: FileStatus;
  oldPath?: string;
  /** Present (true) only for files git does not track yet. */
  untracked?: true;
}

function splitZ(s: string): string[] {
  const parts = s.split("\0");
  if (parts.at(-1) === "") parts.pop();
  return parts;
}

/** Parse `git diff --name-status -z` output. Copies are reported as additions; type changes as modifications. */
export function parseNameStatusZ(raw: string): ChangedFile[] {
  const parts = splitZ(raw);
  const out: ChangedFile[] = [];
  for (let i = 0; i < parts.length; ) {
    const status = parts[i] ?? "";
    const code = status[0];
    if (code === "R" || code === "C") {
      const oldPath = parts[i + 1] ?? "";
      const path = parts[i + 2] ?? "";
      i += 3;
      if (code === "R") out.push({ path, status: "R", oldPath });
      else out.push({ path, status: "A" });
      continue;
    }
    const path = parts[i + 1] ?? "";
    i += 2;
    if (code === "A") out.push({ path, status: "A" });
    else if (code === "D") out.push({ path, status: "D" });
    else if (code === "M" || code === "T") out.push({ path, status: "M" });
    // U (unmerged), X (unknown), B (broken) are ignored — they never appear for tree-vs-worktree diffs we run.
  }
  return out;
}

/**
 * Files changed in `worktree` relative to `base` — committed, staged, unstaged and untracked (PLAN §7).
 * Submodules (gitlinks) are ignored.
 */
export async function changedFiles(worktree: string, base: string): Promise<ChangedFile[]> {
  const [diff, others, gitlinks] = await Promise.all([
    gitOut(["-C", worktree, "diff", "--name-status", "-M", "-z", "--diff-filter=ADMRT", base, "--"], {
      cwd: worktree,
      timeoutMs: 60_000,
    }),
    gitOut(["-C", worktree, "ls-files", "--others", "--exclude-standard", "-z"], {
      cwd: worktree,
      timeoutMs: 60_000,
    }),
    gitOut(["-C", worktree, "ls-files", "-s", "-z"], { cwd: worktree, timeoutMs: 60_000 }),
  ]);
  const submodules = new Set(
    splitZ(gitlinks)
      .filter((l) => l.startsWith("160000 "))
      .map((l) => l.split("\t")[1] ?? ""),
  );
  const files = parseNameStatusZ(diff).filter((f) => !submodules.has(f.path));
  for (const p of splitZ(others)) files.push({ path: p, status: "A", untracked: true });
  return files;
}

/** Content of `path` at `ref` (`git show ref:path`), or null when the path does not exist there. */
export async function fileAt(cwd: string, ref: string, path: string): Promise<string | null> {
  try {
    const r = await runGit(["show", `${ref}:${path}`], { cwd, binary: true, timeoutMs: 30_000 });
    return r.stdout.toString("utf8");
  } catch (e) {
    // Only a missing path is "null"; a bad ref or any other failure must surface.
    if (
      e instanceof GitError &&
      e.code === 128 &&
      /does not exist in|exists on disk, but not in/.test(e.stderr)
    ) {
      return null;
    }
    throw e;
  }
}

/** Current working-tree content of a file, or null if missing. */
export async function readWorkingFile(worktree: string, path: string): Promise<string | null> {
  try {
    return await readFile(join(worktree, path), "utf8");
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === "ENOENT" || err.code === "EISDIR") return null;
    throw e;
  }
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Parse the `@@ -a,b +c,d @@` headers of a unified diff. */
export function parseHunks(diff: string): Hunk[] {
  const out: Hunk[] = [];
  for (const line of diff.split("\n")) {
    const m = HUNK_RE.exec(line);
    if (!m) continue;
    out.push({
      oldStart: Number(m[1]),
      oldLines: m[2] === undefined ? 1 : Number(m[2]),
      newStart: Number(m[3]),
      newLines: m[4] === undefined ? 1 : Number(m[4]),
    });
  }
  return out;
}

function countLines(text: string): number {
  if (text === "") return 0;
  const n = text.split("\n").length;
  return text.endsWith("\n") ? n - 1 : n;
}

/**
 * Zero-context hunks for `path` between `base` and the working tree. Untracked files yield one hunk covering the
 * whole file; deleted files one hunk removing everything.
 */
export async function hunks(worktree: string, base: string, path: string): Promise<Hunk[]> {
  const diff = await gitOut(
    ["-C", worktree, "diff", "-U0", "--no-ext-diff", "--no-renames", base, "--", path],
    {
      cwd: worktree,
      timeoutMs: 30_000,
    },
  );
  const parsed = parseHunks(diff);
  if (parsed.length > 0 || diff.trim() !== "") return parsed;
  // Not tracked at base or no tracked diff: distinguish untracked-new from unchanged.
  const baseContent = await fileAt(worktree, base, path);
  const current = await readWorkingFile(worktree, path);
  if (baseContent === null && current !== null) {
    return [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: countLines(current) }];
  }
  if (baseContent !== null && current === null) {
    return [{ oldStart: 1, oldLines: countLines(baseContent), newStart: 0, newLines: 0 }];
  }
  return [];
}
