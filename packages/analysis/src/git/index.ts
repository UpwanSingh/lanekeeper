import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { copyFile, mkdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { FileChange, Hunk } from "@lanekeeper/protocol";
import { hex16 } from "@lanekeeper/protocol/hash";
import {
  assertRef,
  BASE_ARGS as BASE_ARGS_FOR_SPAWN,
  GitError,
  git,
  gitLine,
  runGit,
  spawnEnv,
} from "./run.ts";

export { assertRef, GitError, git, gitLine, runGit } from "./run.ts";

const WINDOWS = process.platform === "win32";

/**
 * A path as git prints it, in this platform's form. Git for Windows writes `C:/Users/...`; Node's paths are
 * `C:\Users\...`, and comparing the two would find no lane for any file.
 */
export function fromGitPath(path: string): string {
  return WINDOWS && path ? resolve(path) : path;
}

/**
 * The real path of an existing file. On Windows this is the native call, which also expands 8.3 short names
 * (`RUNNER~1` → `runneradmin`), so it matches what git reports.
 */
export function realPath(path: string): string {
  return WINDOWS ? realpathSync.native(path) : realpathSync(path);
}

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
  return fromGitPath(await gitLine(["rev-parse", "--show-toplevel"], { cwd }));
}

/** Worktree root and shared git dir in one call (hot path for hook clients). */
export async function repoLocation(cwd: string): Promise<{ root: string; commonDir: string }> {
  const out = await git(["rev-parse", "--show-toplevel", "--path-format=absolute", "--git-common-dir"], {
    cwd,
  });
  const [root = "", commonDir = ""] = out.trim().split("\n");
  return { root: fromGitPath(root), commonDir: fromGitPath(commonDir) };
}

/** The `.git` directory shared by every worktree of the repository (absolute path). */
export async function gitCommonDir(cwd: string): Promise<string> {
  return fromGitPath(await gitLine(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd }));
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
        path: fromGitPath(value),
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
  const files = new Map(parseNameStatus(diff).map((f) => [f.path, f]));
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
 * A dangling commit whose tree is the three-way merge of `a` and `b` (parents a, b), or null when git can't
 * merge them cleanly. Never moves a ref; used to build pull requests together in CI.
 */
export async function mergeCommit(cwd: string, a: string, b: string): Promise<string | null> {
  const r = await mergeTree(cwd, a, b);
  if (!r.clean) return null;
  return gitLine(
    ["commit-tree", r.treeOid, "-p", assertRef(a), "-p", assertRef(b), "-m", "lanekeeper: merge"],
    {
      cwd,
      env: SNAPSHOT_ENV,
    },
  );
}

const snapshotQueues = new Map<string, Promise<unknown>>();

/**
 * Captures the worktree (tracked changes + untracked, non-ignored files) as a dangling commit, through a
 * private index kept under `<git-common-dir>/lanekeeper/index/`. The user's index, stash, refs and HEAD are
 * never modified. Snapshots of one worktree run one at a time (they share the private index).
 */
export function snapshotWorktree(worktree: string): Promise<Snapshot> {
  const previous = snapshotQueues.get(worktree) ?? Promise.resolve();
  const run = previous.then(
    () => takeSnapshot(worktree),
    () => takeSnapshot(worktree),
  );
  snapshotQueues.set(
    worktree,
    run.catch(() => undefined),
  );
  return run;
}

async function takeSnapshot(worktree: string): Promise<Snapshot> {
  const [head = "", headTree = "", rawIndexPath = "", rawCommonDir = ""] = (
    await git(
      [
        "rev-parse",
        "--path-format=absolute",
        "HEAD",
        "HEAD^{tree}",
        "--git-path",
        "index",
        "--git-common-dir",
      ],
      {
        cwd: worktree,
      },
    )
  )
    .trim()
    .split("\n");
  const indexPath = fromGitPath(rawIndexPath);
  const commonDir = fromGitPath(rawCommonDir);
  // The private index persists between snapshots so its stat cache stays warm: `add -A` then only stats files.
  // It is re-seeded from the user's index whenever HEAD moves.
  const dir = join(commonDir, "lanekeeper", "index");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const privateIndex = join(dir, hex16(worktree));
  const headMarker = `${privateIndex}.head`;
  const env = { ...SNAPSHOT_ENV, GIT_INDEX_FILE: privateIndex };
  const seededFor = await readFile(headMarker, "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return "";
    throw err;
  });
  if (seededFor.trim() !== head) {
    try {
      // The copy keeps the original's timestamps: git decides which entries are "racily clean" (stat can't be
      // trusted, content must be re-read) by comparing them with the index file's mtime.
      const st = await stat(indexPath);
      await copyFile(indexPath, privateIndex);
      await utimes(privateIndex, st.atime, st.mtime);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      await git(["read-tree", head], { cwd: worktree, env });
    }
    await writeFile(headMarker, `${head}\n`, { mode: 0o600 });
  }
  await git(["add", "-A", "--", ":/"], { cwd: worktree, env });
  const tree = await gitLine(["write-tree"], { cwd: worktree, env });
  if (tree === headTree) return { commit: head, head, dirty: false };
  const commit = await gitLine(["commit-tree", tree, "-p", head, "-m", "lanekeeper snapshot"], {
    cwd: worktree,
    env,
  });
  return { commit, head, dirty: true };
}

// ---------------------------------------------------------------------------------------------------------
// Commit-to-commit helpers. The change model diffs the base against a worktree snapshot commit, so untracked
// files are ordinary additions and the snapshot id doubles as a cache key.

export interface TreeEntry {
  path: string;
  oid: string;
}

/** Every blob in `commit` (submodules and symlink targets excluded). */
export async function lsTree(cwd: string, commit: string): Promise<TreeEntry[]> {
  const out = await git(["ls-tree", "-r", "-z", "--full-tree", assertRef(commit)], { cwd });
  const entries: TreeEntry[] = [];
  for (const record of out.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type, oid] = record.slice(0, tab).split(" ");
    if (type === "blob" && mode !== "120000" && oid) entries.push({ path: record.slice(tab + 1), oid });
  }
  return entries;
}

function parseNameStatus(out: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; ) {
    const code = parts[i++];
    if (!code) continue;
    const letter = code[0];
    if (letter === "R" || letter === "C") {
      const oldPath = parts[i++]!;
      const path = parts[i++]!;
      files.push(letter === "R" ? { path, status: "R", oldPath } : { path, status: "A" });
    } else {
      const path = parts[i++]!;
      files.push({ path, status: letter === "A" ? "A" : letter === "D" ? "D" : "M" });
    }
  }
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Files that differ between two commits, with rename detection. */
export async function diffNameStatus(cwd: string, a: string, b: string): Promise<ChangedFile[]> {
  return parseNameStatus(
    await git(["diff", "--name-status", "-M", "-z", ...DIFF_FLAGS, assertRef(a), assertRef(b)], { cwd }),
  );
}

/** Zero-context hunks between two commits for `paths` (include both sides of a rename). */
export async function diffTreeHunks(
  cwd: string,
  a: string,
  b: string,
  paths: readonly string[],
): Promise<Map<string, Hunk[]>> {
  const result = new Map<string, Hunk[]>();
  assertRef(a);
  assertRef(b);
  await Promise.all(
    chunks(paths).map(async (batch) => {
      const out = await git(
        [
          "diff",
          "-U0",
          "-M",
          ...DIFF_FLAGS,
          "--src-prefix=a/",
          "--dst-prefix=b/",
          a,
          b,
          "--",
          ...batch.map(literalPathspec),
        ],
        { cwd },
      );
      for (const [path, hunks] of parseUnifiedDiff(out)) result.set(path, hunks);
    }),
  );
  return result;
}

export interface Blob {
  oid: string;
  content: string;
}

/**
 * Reads many `<rev>:<path>` objects through one `git cat-file --batch` process. Missing objects map to null.
 * Specs containing a newline can't be expressed in batch input and are read individually.
 */
export function catFileBatch(cwd: string, specs: readonly string[]): Promise<Map<string, Blob | null>> {
  const result = new Map<string, Blob | null>();
  const batchable = specs.filter((s) => !s.includes("\n"));
  const odd = specs.filter((s) => s.includes("\n"));
  if (batchable.length === 0) return readOdd(cwd, odd, result);
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...BASE_ARGS_FOR_SPAWN, "cat-file", "--batch"], {
      cwd,
      env: spawnEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const chunksOut: Buffer[] = [];
    let stderr = "";
    // Generous per-object budget: a slow disk delays us, it must not fail the whole batch.
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000 + batchable.length * 5);
    // If git exits early the pending stdin write fails with EPIPE; the close handler reports the real error.
    child.stdin.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code !== "EPIPE") stderr += String(err);
    });
    child.stdout.on("data", (d: Buffer) => chunksOut.push(d));
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(
          new GitError(
            `git cat-file --batch exited with ${code}: ${stderr.trim()}`,
            ["cat-file"],
            code,
            stderr,
          ),
        );
        return;
      }
      const buf = Buffer.concat(chunksOut);
      let pos = 0;
      for (const spec of batchable) {
        const nl = buf.indexOf(10, pos);
        if (nl < 0) break;
        const header = buf.toString("utf8", pos, nl);
        pos = nl + 1;
        const m = /^([0-9a-f]+) (\w+) (\d+)$/.exec(header);
        if (!m) {
          result.set(spec, null);
          continue;
        }
        const size = Number(m[3]);
        result.set(
          spec,
          m[2] === "blob" ? { oid: m[1]!, content: buf.toString("utf8", pos, pos + size) } : null,
        );
        pos += size + 1;
      }
      readOdd(cwd, odd, result).then(resolve, reject);
    });
    child.stdin.end(`${batchable.join("\n")}\n`);
  });
}

async function readOdd(
  cwd: string,
  specs: readonly string[],
  into: Map<string, Blob | null>,
): Promise<Map<string, Blob | null>> {
  for (const spec of specs) {
    const colon = spec.indexOf(":");
    const content = await fileAt(cwd, spec.slice(0, colon), spec.slice(colon + 1));
    into.set(spec, content === null ? null : { oid: "", content });
  }
  return into;
}

/** One file that changed together with another in recent commits, and how often. */
export interface CoChange {
  path: string;
  with: string;
  times: number;
}

/**
 * Files that changed together with each of `paths` in the last `commits` non-merge commits up to `ref` (the lane
 * planner's history evidence). Commits touching more than `maxFiles` files (mass renames, formatting, lockfile bumps)
 * say nothing about what belongs together and are skipped. Pairs that happened fewer than `minTimes` times are dropped;
 * each path keeps its `perPath` most frequent partners, ties by path.
 */
export async function coChangedFiles(
  cwd: string,
  ref: string,
  paths: readonly string[],
  opts: { commits?: number; maxFiles?: number; minTimes?: number; perPath?: number } = {},
): Promise<CoChange[]> {
  const { commits = 200, maxFiles = 50, minTimes = 2, perPath = 10 } = opts;
  const wanted = new Set(paths);
  if (wanted.size === 0) return [];
  const out = await runGit(
    ["log", "--no-merges", "--name-only", "--format=%x00", "-n", String(commits), assertRef(ref), "--"],
    { cwd, timeoutMs: 60_000 },
  );
  const counts = new Map<string, Map<string, number>>();
  for (const block of out.stdout.split("\0")) {
    const files = [
      ...new Set(
        block
          .split("\n")
          .filter((l) => l.trim() !== "")
          .map((l) => unquoteGitPath(l)),
      ),
    ];
    if (files.length < 2 || files.length > maxFiles) continue;
    for (const p of files) {
      if (!wanted.has(p)) continue;
      const partners = counts.get(p) ?? new Map<string, number>();
      for (const other of files) if (other !== p) partners.set(other, (partners.get(other) ?? 0) + 1);
      counts.set(p, partners);
    }
  }
  return paths.flatMap((p) =>
    [...(counts.get(p) ?? [])]
      .filter(([, n]) => n >= minTimes)
      .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))
      .slice(0, perPath)
      .map(([other, times]) => ({ path: p, with: other, times })),
  );
}
