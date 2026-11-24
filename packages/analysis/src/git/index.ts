import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { FileChange, FileStatus, Hunk } from "@lanekeeper/protocol";
import { assertRef, GitError, git, gitLine, runGit } from "./run.ts";

export { assertRef, GitError, git, gitLine, runGit } from "./run.ts";

/** Pathspec matching exactly one repo-relative path, whatever directory git runs in. */
function literalPathspec(path: string): string {
  return `:(top,literal)${path}`;
}

/** Splits long path lists so a single command line never hits the OS argument limit. */
function chunks<T>(items: readonly T[], size = 500): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

const DIFF_FLAGS = ["--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all"];

export interface GitVersion {
  major: number;
  minor: number;
  patch: number;
  raw: string;
}

export const MIN_GIT_VERSION = { major: 2, minor: 38 } as const;

export async function gitVersion(cwd = process.cwd()): Promise<GitVersion> {
  const raw = await gitLine(["version"], { cwd });
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(raw);
  if (!m) throw new GitError(`Unrecognized git version output: ${raw}`, ["version"], 0, "");
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3] ?? 0), raw };
}

export async function repoRoot(cwd: string): Promise<string> {
  return await gitLine(["rev-parse", "--show-toplevel"], { cwd });
}

/** The `.git` directory shared by every worktree of the repository (absolute path). */
export async function gitCommonDir(cwd: string): Promise<string> {
  return await gitLine(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd });
}

export interface Worktree {
  path: string;
  head: string | null;
  branch: string | null;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
  isMain: boolean;
}

export async function listWorktrees(cwd: string): Promise<Worktree[]> {
  const out = await git(["worktree", "list", "--porcelain", "-z"], { cwd });
  const result: Worktree[] = [];
  let cur: Worktree | null = null;
  for (const field of out.split("\0")) {
    if (field === "") {
      if (cur) result.push(cur);
      cur = null;
      continue;
    }
    const sp = field.indexOf(" ");
    const key = sp < 0 ? field : field.slice(0, sp);
    const value = sp < 0 ? "" : field.slice(sp + 1);
    if (key === "worktree") {
      cur = {
        path: value,
        head: null,
        branch: null,
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
        isMain: result.length === 0,
      };
    } else if (cur) {
      if (key === "HEAD") cur.head = value;
      else if (key === "branch") cur.branch = value.replace(/^refs\/heads\//, "");
      else if (key === "detached") cur.detached = true;
      else if (key === "bare") cur.bare = true;
      else if (key === "locked") cur.locked = true;
      else if (key === "prunable") cur.prunable = true;
    }
  }
  if (cur) result.push(cur);
  return result;
}

async function resolves(cwd: string, ref: string): Promise<boolean> {
  const r = await runGit(["rev-parse", "--verify", "--quiet", `${assertRef(ref)}^{commit}`], {
    cwd,
    okCodes: [0, 1],
  });
  return r.exitCode === 0;
}

/**
 * The base ref lanes are compared against: an explicit override, else `origin/HEAD`, else the first of
 * origin/main, origin/master, main, master that exists.
 */
export async function defaultBase(cwd: string, override?: string): Promise<string> {
  if (override) {
    if (await resolves(cwd, override)) return override;
    throw new GitError(`Base ref "${override}" does not resolve to a commit`, ["rev-parse", override], 1, "");
  }
  const sym = await runGit(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], {
    cwd,
    okCodes: [0, 1, 128],
  });
  const originHead = sym.stdout.trim();
  if (sym.exitCode === 0 && originHead && (await resolves(cwd, originHead))) return originHead;
  for (const candidate of ["origin/main", "origin/master", "main", "master"]) {
    if (await resolves(cwd, candidate)) return candidate;
  }
  throw new GitError("Could not determine a base branch; set `base` in .lanekeeper/config.yml", [], 1, "");
}

export async function mergeBase(cwd: string, a: string, b: string): Promise<string> {
  return await gitLine(["merge-base", assertRef(a), assertRef(b)], { cwd });
}

export async function revParse(cwd: string, ref: string): Promise<string> {
  return await gitLine(["rev-parse", "--verify", `${assertRef(ref)}^{commit}`], { cwd });
}

export type ChangedFile = Omit<FileChange, "hunks">;

/**
 * Files that differ between `base` and the worktree's current state, including uncommitted, staged and
 * untracked (non-ignored) files. Submodules are ignored.
 */
export async function changedFiles(worktree: string, base: string): Promise<ChangedFile[]> {
  const [diff, untracked] = await Promise.all([
    git(["diff", "--name-status", "-M", "-z", ...DIFF_FLAGS, assertRef(base)], { cwd: worktree }),
    git(["ls-files", "--others", "--exclude-standard", "--full-name", "-z", "--", ":/"], { cwd: worktree }),
  ]);
  const files = new Map<string, ChangedFile>();
  const parts = diff.split("\0");
  for (let i = 0; i < parts.length; ) {
    const code = parts[i++];
    if (!code) continue;
    const letter = code[0];
    if (letter === "R") {
      const oldPath = parts[i++]!;
      const path = parts[i++]!;
      files.set(path, { path, status: "R", oldPath });
    } else if (letter === "C") {
      i++;
      const path = parts[i++]!;
      files.set(path, { path, status: "A" });
    } else {
      const path = parts[i++]!;
      const status: FileStatus = letter === "A" ? "A" : letter === "D" ? "D" : "M";
      files.set(path, { path, status });
    }
  }
  for (const path of untracked.split("\0")) {
    // Entries ending in "/" are nested repositories, not files.
    if (path && !path.endsWith("/") && !files.has(path)) files.set(path, { path, status: "A" });
  }
  return [...files.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Content of `path` at `ref`, or null when the path does not exist there. Throws for a bad ref. */
export async function fileAt(cwd: string, ref: string, path: string): Promise<string | null> {
  try {
    return await git(["cat-file", "blob", `${assertRef(ref)}:${path}`], { cwd });
  } catch (err) {
    if (err instanceof GitError && /does not exist in|exists on disk, but not in/.test(err.stderr))
      return null;
    throw err;
  }
}

/** Current working-tree content of `path`, or null when it does not exist. */
export async function readWorking(worktree: string, path: string): Promise<string | null> {
  try {
    return await readFile(resolve(worktree, path), "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EISDIR") return null;
    throw err;
  }
}

const utf8 = new TextEncoder();
const ESCAPES: Record<string, number> = { n: 10, t: 9, r: 13, b: 8, f: 12, a: 7, v: 11, '"': 34, "\\": 92 };

/** Reverses git's C-style quoting of unusual paths ("a\"b" → a"b, octal escapes → UTF-8 bytes). */
export function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"')) return raw;
  const bytes: number[] = [];
  const body = raw.slice(1, -1);
  let run = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== "\\") continue;
    bytes.push(...utf8.encode(body.slice(run, i)));
    const next = body[i + 1] ?? "";
    if (/[0-7]/.test(next)) {
      bytes.push(Number.parseInt(body.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(ESCAPES[next] ?? next.charCodeAt(0));
      i += 1;
    }
    run = i + 1;
  }
  bytes.push(...utf8.encode(body.slice(run)));
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function headerPath(line: string, prefix: string): string | null {
  let rest = line.slice(4);
  if (rest === "/dev/null") return null;
  if (rest.endsWith("\t")) rest = rest.slice(0, -1);
  const p = unquoteGitPath(rest);
  return p.startsWith(prefix) ? p.slice(prefix.length) : p;
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Parses `git diff -U0` output into hunks keyed by the new path (old path for deletions). */
export function parseUnifiedDiff(out: string): Map<string, Hunk[]> {
  const result = new Map<string, Hunk[]>();
  let oldPath: string | null = null;
  let current: Hunk[] | null = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("diff --git ")) {
      current = null;
      oldPath = null;
    } else if (line.startsWith("--- ") && current === null) {
      oldPath = headerPath(line, "a/");
    } else if (line.startsWith("+++ ") && current === null) {
      const key = headerPath(line, "b/") ?? oldPath;
      if (key === null) continue;
      current = result.get(key) ?? [];
      result.set(key, current);
    } else if (line.startsWith("@@") && current) {
      const m = HUNK_RE.exec(line);
      if (!m) continue;
      current.push({
        oldStart: Number(m[1]),
        oldLines: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]),
        newLines: m[4] === undefined ? 1 : Number(m[4]),
      });
    }
  }
  return result;
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  let n = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return text.endsWith("\n") ? n : n + 1;
}

/**
 * Zero-context hunks between `base` and the working tree for `paths` (include both sides of a rename).
 * Untracked files get a single hunk covering the whole file.
 */
export async function diffHunks(
  worktree: string,
  base: string,
  paths: readonly string[],
): Promise<Map<string, Hunk[]>> {
  const result = new Map<string, Hunk[]>();
  if (paths.length === 0) return result;
  assertRef(base);
  const untracked: string[] = [];
  await Promise.all(
    chunks(paths).map(async (batch) => {
      const specs = batch.map(literalPathspec);
      const [out, others] = await Promise.all([
        git(
          ["diff", "-U0", "-M", ...DIFF_FLAGS, "--src-prefix=a/", "--dst-prefix=b/", base, "--", ...specs],
          {
            cwd: worktree,
          },
        ),
        git(["ls-files", "--others", "--exclude-standard", "--full-name", "-z", "--", ...specs], {
          cwd: worktree,
        }),
      ]);
      for (const [path, hunks] of parseUnifiedDiff(out)) result.set(path, hunks);
      for (const path of others.split("\0")) if (path) untracked.push(path);
    }),
  );
  const root = untracked.length > 0 ? await repoRoot(worktree) : worktree;
  await Promise.all(
    untracked
      .filter((path) => !result.has(path))
      .map(async (path) => {
        const content = await readWorking(root, path);
        const lines = content === null ? 0 : countLines(content);
        result.set(path, lines === 0 ? [] : [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: lines }]);
      }),
  );
  return result;
}

export interface MergeTreeMessage {
  paths: string[];
  type: string;
  message: string;
}

export interface MergeTreeResult {
  clean: boolean;
  treeOid: string;
  conflictedPaths: string[];
  messages: MergeTreeMessage[];
}

/** In-memory three-way merge of two commits (`git merge-tree --write-tree`); touches no refs or files. */
export async function mergeTree(cwd: string, a: string, b: string): Promise<MergeTreeResult> {
  const r = await runGit(
    ["merge-tree", "--write-tree", "--name-only", "--messages", "-z", assertRef(a), assertRef(b)],
    {
      cwd,
      okCodes: [0, 1],
    },
  );
  const parts = r.stdout.split("\0");
  const treeOid = parts[0] ?? "";
  let i = 1;
  const conflictedPaths: string[] = [];
  while (i < parts.length && parts[i] !== "") conflictedPaths.push(parts[i++]!);
  i++; // blank separator between conflicted paths and messages
  const messages: MergeTreeMessage[] = [];
  while (i < parts.length) {
    const count = Number(parts[i]);
    if (!Number.isInteger(count) || parts[i] === "") break;
    const paths = parts.slice(i + 1, i + 1 + count);
    i += 1 + count;
    const type = parts[i++] ?? "";
    const message = (parts[i++] ?? "").trimEnd();
    messages.push({ paths, type, message });
  }
  return { clean: r.exitCode === 0, treeOid, conflictedPaths: [...new Set(conflictedPaths)], messages };
}

export interface Snapshot {
  /** A commit whose tree is the worktree's current content (HEAD itself when clean). */
  commit: string;
  head: string;
  dirty: boolean;
}

// Fixed identity and date: snapshot commits depend only on tree + parent, so identical worktree states
// produce identical commit ids (cache-friendly) and the user's git identity is never required.
const SNAPSHOT_ENV = {
  GIT_AUTHOR_NAME: "Lanekeeper",
  GIT_AUTHOR_EMAIL: "snapshot@lanekeeper.invalid",
  GIT_COMMITTER_NAME: "Lanekeeper",
  GIT_COMMITTER_EMAIL: "snapshot@lanekeeper.invalid",
  GIT_AUTHOR_DATE: "@0 +0000",
  GIT_COMMITTER_DATE: "@0 +0000",
};

/**
 * Captures the worktree (tracked changes + untracked, non-ignored files) as a dangling commit, using a
 * private copy of the index. The user's index, stash, refs and HEAD are never modified.
 */
export async function snapshotWorktree(worktree: string): Promise<Snapshot> {
  const [head, status, indexPath] = await Promise.all([
    revParse(worktree, "HEAD"),
    git(["status", "--porcelain=v1", "-z", "-uall", "--ignore-submodules=all"], { cwd: worktree }),
    gitLine(["rev-parse", "--path-format=absolute", "--git-path", "index"], { cwd: worktree }),
  ]);
  if (status === "") return { commit: head, head, dirty: false };

  const tmp = await mkdtemp(join(tmpdir(), "lk-index-"));
  const tmpIndex = join(tmp, "index");
  try {
    const env = { ...SNAPSHOT_ENV, GIT_INDEX_FILE: tmpIndex };
    try {
      // Starting from a copy keeps the stat cache, so `add -A` only rehashes files that actually changed.
      await copyFile(indexPath, tmpIndex);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      await git(["read-tree", head], { cwd: worktree, env });
    }
    await git(["add", "-A", "--", ":/"], { cwd: worktree, env });
    const tree = await gitLine(["write-tree"], { cwd: worktree, env });
    const commit = await gitLine(["commit-tree", tree, "-p", head, "-m", "lanekeeper snapshot"], {
      cwd: worktree,
      env,
    });
    return { commit, head, dirty: true };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
