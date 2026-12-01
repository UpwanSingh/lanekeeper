import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type FixtureRepo, makeRepo } from "../../../e2e/fixtures/make-repo.ts";
import {
  catFileBatch,
  changedFiles,
  coChangedFiles,
  defaultBase,
  diffHunks,
  diffNameStatus,
  diffTreeHunks,
  fileAt,
  GitError,
  gitCommonDir,
  gitVersion,
  listWorktrees,
  lsTree,
  mergeBase,
  mergeCommit,
  mergeTree,
  repoRoot,
  snapshotWorktree,
  unquoteGitPath,
} from "../src/git/index.ts";

let repos: FixtureRepo[] = [];
function repo(files?: Record<string, string>) {
  const r = makeRepo(files);
  repos.push(r);
  return r;
}
afterEach(() => {
  for (const r of repos) r.cleanup();
  repos = [];
});

describe("git basics", () => {
  it("reports a git version of at least 2.38", async () => {
    const v = await gitVersion();
    expect(v.major * 100 + v.minor).toBeGreaterThanOrEqual(238);
  });

  it("finds the repo root and the shared common dir from any worktree", async () => {
    const r = repo();
    const wt = r.addWorktree("moscow");
    expect(await repoRoot(wt.dir)).toBe(wt.dir);
    expect(await repoRoot(join(r.dir))).toBe(r.dir);
    expect(await gitCommonDir(wt.dir)).toBe(join(r.dir, ".git"));
    expect(await gitCommonDir(r.dir)).toBe(join(r.dir, ".git"));
  });

  it("throws GitError outside a repository", async () => {
    await expect(repoRoot("/")).rejects.toBeInstanceOf(GitError);
  });
});

describe("listWorktrees", () => {
  it("lists main, branch, detached and oddly named worktrees", async () => {
    const r = repo();
    r.addWorktree("moscow");
    r.addWorktree("lima detached", { branch: null });
    r.addWorktree("zürich ünïcode", { branch: "feat/ü" });
    const wts = await listWorktrees(r.dir);
    expect(wts).toHaveLength(4);
    // Paths are in the platform's form (backslashes on Windows), so name them with basename.
    const byName = Object.fromEntries(wts.map((w) => [basename(w.path), w]));
    expect(byName.main?.branch).toBe("main");
    expect(byName.main?.isMain).toBe(true);
    expect(byName.moscow?.branch).toBe("moscow");
    expect(byName["lima detached"]?.branch).toBeNull();
    expect(byName["lima detached"]?.detached).toBe(true);
    expect(byName["zürich ünïcode"]?.branch).toBe("feat/ü");
    for (const w of wts) expect(w.head).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe("defaultBase and mergeBase", () => {
  it("falls back to main when there is no remote", async () => {
    const r = repo();
    expect(await defaultBase(r.dir)).toBe("main");
  });

  it("prefers origin/HEAD in a clone", async () => {
    const r = repo();
    const cloneDir = join(r.dir, "..", "clone");
    execFileSync("git", ["clone", "-q", r.dir, cloneDir]);
    expect(await defaultBase(cloneDir)).toBe("origin/main");
  });

  it("uses an explicit override when it resolves", async () => {
    const r = repo();
    r.git("branch", "develop");
    expect(await defaultBase(r.dir, "develop")).toBe("develop");
    await expect(defaultBase(r.dir, "nope")).rejects.toBeInstanceOf(GitError);
  });

  it("computes the merge base of two branches", async () => {
    const r = repo();
    const base = r.git("rev-parse", "HEAD");
    const wt = r.addWorktree("a");
    wt.write({ "a.txt": "a\n" });
    wt.commit("a");
    r.write({ "m.txt": "m\n" });
    r.commit("m");
    expect(await mergeBase(r.dir, "main", "a")).toBe(base);
  });
});

describe("changedFiles", () => {
  it("includes committed, staged, unstaged, untracked, deleted and renamed files", async () => {
    const r = repo({
      "keep.ts": "export const keep = 1;\n",
      "edit.ts": "export const edit = 1;\n",
      "gone.ts": "export const gone = 1;\n",
      "old name.ts":
        "export function moved() {\n  return 'a fairly long body so rename detection works';\n}\n",
      ".gitignore": "ignored/\n",
    });
    const wt = r.addWorktree("lane");
    wt.write({ "committed.ts": "export const c = 1;\n" });
    wt.commit("lane commit");
    wt.write({ "staged.ts": "export const s = 1;\n" });
    wt.git("add", "staged.ts");
    wt.write({
      "edit.ts": "export const edit = 2;\n",
      "untracked dir/new ü.ts": "x\n",
      "ignored/x.ts": "y\n",
    });
    wt.remove("gone.ts");
    wt.git("mv", "old name.ts", "new name.ts");

    const files = await changedFiles(wt.dir, "main");
    const byPath = Object.fromEntries(files.map((f) => [f.path, f]));
    expect(byPath["committed.ts"]?.status).toBe("A");
    expect(byPath["staged.ts"]?.status).toBe("A");
    expect(byPath["edit.ts"]?.status).toBe("M");
    expect(byPath["gone.ts"]?.status).toBe("D");
    expect(byPath["untracked dir/new ü.ts"]?.status).toBe("A");
    expect(byPath["new name.ts"]).toMatchObject({ status: "R", oldPath: "old name.ts" });
    expect(byPath["ignored/x.ts"]).toBeUndefined();
    expect(byPath["keep.ts"]).toBeUndefined();
  });

  it("ignores submodule entries", async () => {
    const sub = repo({ "lib.ts": "export const lib = 1;\n" });
    const r = repo();
    r.git("-c", "protocol.file.allow=always", "submodule", "add", "-q", sub.dir, "vendor/sub");
    r.commit("add submodule");
    const wt = r.addWorktree("lane");
    const files = await changedFiles(wt.dir, "main");
    expect(files.map((f) => f.path)).not.toContain("vendor/sub");
  });
});

describe("file contents and hunks", () => {
  it("reads a file at a ref and returns null when it does not exist", async () => {
    const r = repo({ "a b/ü.ts": "one\n" });
    expect(await fileAt(r.dir, "main", "a b/ü.ts")).toBe("one\n");
    expect(await fileAt(r.dir, "main", "missing.ts")).toBeNull();
  });

  it("parses zero-context hunks for modified and untracked files", async () => {
    const r = repo({ "a b.ts": "1\n2\n3\n4\n5\n" });
    const wt = r.addWorktree("lane");
    wt.write({ "a b.ts": "1\nTWO\n3\n4\n5\n6\n7\n", "new.ts": "x\ny\nz\n" });
    const hunks = await diffHunks(wt.dir, "main", ["a b.ts", "new.ts"]);
    expect(hunks.get("a b.ts")).toEqual([
      { oldStart: 2, oldLines: 1, newStart: 2, newLines: 1 },
      { oldStart: 5, oldLines: 0, newStart: 6, newLines: 2 },
    ]);
    expect(hunks.get("new.ts")).toEqual([{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 3 }]);
  });
});

describe("mergeTree", () => {
  it("reports a clean merge", async () => {
    const r = repo({ "a.ts": "a\n", "b.ts": "b\n" });
    const x = r.addWorktree("x");
    x.write({ "a.ts": "A\n" });
    x.commit("x");
    const y = r.addWorktree("y");
    y.write({ "b.ts": "B\n" });
    y.commit("y");
    const res = await mergeTree(r.dir, "x", "y");
    expect(res.clean).toBe(true);
    expect(res.conflictedPaths).toEqual([]);
    expect(res.treeOid).toMatch(/^[0-9a-f]{40}$/);
  });

  it("reports conflicted paths and messages", async () => {
    const r = repo({ "a b.ts": "1\n2\n3\n" });
    const x = r.addWorktree("x");
    x.write({ "a b.ts": "1\nX\n3\n" });
    x.commit("x");
    const y = r.addWorktree("y");
    y.write({ "a b.ts": "1\nY\n3\n" });
    y.commit("y");
    const res = await mergeTree(r.dir, "x", "y");
    expect(res.clean).toBe(false);
    expect(res.conflictedPaths).toEqual(["a b.ts"]);
    expect(res.messages.some((m) => m.type.startsWith("CONFLICT"))).toBe(true);
  });
});

describe("mergeCommit", () => {
  it("commits a clean merge without moving any ref, and gives up on conflicts", async () => {
    const r = repo({ "a.ts": "1\n2\n3\n", "b.ts": "b\n" });
    const x = r.addWorktree("x");
    x.write({ "a.ts": "X\n2\n3\n" });
    x.commit("x");
    const y = r.addWorktree("y");
    y.write({ "b.ts": "B\n" });
    y.commit("y");
    const refs = r.git("for-each-ref");
    const merged = await mergeCommit(r.dir, "x", "y");
    expect(r.git("show", `${merged}:a.ts`)).toBe("X\n2\n3");
    expect(r.git("show", `${merged}:b.ts`)).toBe("B");
    expect(r.git("rev-list", "--parents", "-n", "1", merged!).split(" ")).toHaveLength(3);
    expect(r.git("for-each-ref")).toBe(refs);
    const z = r.addWorktree("z");
    z.write({ "a.ts": "Z\n2\n3\n" });
    z.commit("z");
    expect(await mergeCommit(r.dir, "x", "z")).toBeNull();
  });
});

describe("snapshotWorktree", () => {
  function userState(dir: string, git: (...a: string[]) => string) {
    const indexPath = git("rev-parse", "--git-path", "index");
    return {
      index: readFileSync(isAbsolute(indexPath) ? indexPath : join(dir, indexPath)).toString("base64"),
      status: git("status", "--porcelain=v1", "-uall"),
      refs: git("for-each-ref"),
      stash: git("stash", "list"),
      head: git("rev-parse", "HEAD"),
    };
  }

  it("captures uncommitted and untracked changes without touching index, stash, refs or HEAD", async () => {
    const r = repo({ "a.ts": "a\n", "b.ts": "b\n", ".gitignore": "*.log\n" });
    const wt = r.addWorktree("lane");
    wt.write({ "a.ts": "A (unstaged)\n", "staged.ts": "s\n", "untracked.ts": "u\n", "debug.log": "no\n" });
    wt.git("add", "staged.ts");
    wt.remove("b.ts");
    const before = userState(wt.dir, wt.git);
    const before2 = userState(r.dir, r.git);

    const snap = await snapshotWorktree(wt.dir);

    expect(userState(wt.dir, wt.git)).toEqual(before);
    expect(userState(r.dir, r.git)).toEqual(before2);
    expect(snap.commit).not.toBe(before.head);
    const tree = wt.git("ls-tree", "-r", "--name-only", snap.commit).split("\n");
    expect(tree.sort()).toEqual([".gitignore", "a.ts", "staged.ts", "untracked.ts"]);
    expect(wt.git("show", `${snap.commit}:a.ts`)).toBe("A (unstaged)");
    expect(wt.git("rev-parse", `${snap.commit}^`)).toBe(before.head);
  });

  it("returns HEAD itself when the worktree is clean", async () => {
    const r = repo();
    const wt = r.addWorktree("lane");
    const snap = await snapshotWorktree(wt.dir);
    expect(snap.commit).toBe(wt.git("rev-parse", "HEAD"));
    expect(snap.dirty).toBe(false);
  });

  it("lets mergeTree compare two uncommitted lanes", async () => {
    const r = repo({ "a.ts": "1\n2\n3\n" });
    const x = r.addWorktree("x");
    const y = r.addWorktree("y");
    x.write({ "a.ts": "1\nX\n3\n" });
    y.write({ "a.ts": "1\nY\n3\n" });
    const sx = await snapshotWorktree(x.dir);
    const sy = await snapshotWorktree(y.dir);
    const res = await mergeTree(r.dir, sx.commit, sy.commit);
    expect(res.conflictedPaths).toEqual(["a.ts"]);
    // the user's working files are untouched
    expect(readFileSync(join(x.dir, "a.ts"), "utf8")).toBe("1\nX\n3\n");
    writeFileSync(join(y.dir, "a.ts"), "1\n2\n3\n");
    expect(y.git("status", "--porcelain")).toBe("");
  });
});

describe("robustness against user config and odd input", () => {
  it("parses diffs even when the user forces color and textconv", async () => {
    const r = repo({ "a.json": "1\n2\n", ".gitattributes": "*.json diff=upper\n" });
    r.git("config", "color.diff", "always");
    r.git("config", "color.ui", "always");
    r.git("config", "diff.upper.textconv", "tr a-z A-Z <");
    r.git("config", "diff.noprefix", "true");
    const wt = r.addWorktree("lane");
    wt.write({ "a.json": "1\nX\n" });
    const hunks = await diffHunks(wt.dir, "main", ["a.json"]);
    expect(hunks.get("a.json")).toEqual([{ oldStart: 2, oldLines: 1, newStart: 2, newLines: 1 }]);
  });

  it("treats glob characters and leading colons in paths literally", async () => {
    // A leading colon is pathspec magic; Windows file names can't contain one, so there the case is a no-op.
    const odd = process.platform === "win32" ? "(odd).ts" : ":odd.ts";
    const r = repo({ "src/[id].tsx": "a\n", "src/i.tsx": "i\n", [odd]: "o\n" });
    const wt = r.addWorktree("lane");
    wt.write({ "src/[id].tsx": "A\n", [odd]: "O\n", "src/[new].tsx": "n\n" });
    const hunks = await diffHunks(wt.dir, "main", ["src/[id].tsx", odd, "src/[new].tsx"]);
    expect([...hunks.keys()].sort()).toEqual([odd, "src/[id].tsx", "src/[new].tsx"].sort());
  });

  it("returns repo-relative paths when called from a subdirectory", async () => {
    const r = repo({ "pkg/src/a.ts": "a\n", "other/b.ts": "b\n" });
    const wt = r.addWorktree("lane");
    wt.write({ "pkg/src/a.ts": "A\n", "pkg/src/new.ts": "n\n", "other/new.ts": "n\n" });
    const files = await changedFiles(join(wt.dir, "pkg"), "main");
    expect(files.map((f) => f.path)).toEqual(["other/new.ts", "pkg/src/a.ts", "pkg/src/new.ts"]);
    const hunks = await diffHunks(join(wt.dir, "pkg"), "main", ["pkg/src/new.ts", "other/new.ts"]);
    expect([...hunks.keys()].sort()).toEqual(["other/new.ts", "pkg/src/new.ts"]);
  });

  it("rejects refs that look like options", async () => {
    const r = repo();
    await expect(changedFiles(r.dir, "--output=/tmp/x")).rejects.toThrow(/Invalid ref/);
    await expect(mergeTree(r.dir, "main", "-x")).rejects.toThrow(/Invalid ref/);
    await expect(fileAt(r.dir, "--help", "a")).rejects.toThrow(/Invalid ref/);
  });

  it("throws from fileAt for a bad ref instead of reporting a missing file", async () => {
    const r = repo({ "a.ts": "a\n" });
    await expect(fileAt(r.dir, "no-such-ref", "a.ts")).rejects.toBeInstanceOf(GitError);
  });

  it("ignores GIT_DIR and GIT_INDEX_FILE inherited from a calling git hook", async () => {
    const other = repo({ "x.ts": "x\n" });
    const r = repo({ "a.ts": "a\n" });
    const wt = r.addWorktree("lane");
    wt.write({ "a.ts": "A\n" });
    const saved = { dir: process.env.GIT_DIR, index: process.env.GIT_INDEX_FILE };
    process.env.GIT_DIR = join(other.dir, ".git");
    process.env.GIT_INDEX_FILE = join(other.dir, ".git", "index");
    try {
      expect((await changedFiles(wt.dir, "main")).map((f) => f.path)).toEqual(["a.ts"]);
    } finally {
      if (saved.dir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved.dir;
      if (saved.index === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = saved.index;
    }
  });

  it("unquotes C-quoted paths that also contain astral characters", () => {
    expect(unquoteGitPath('"docs/\\"hi\\"😀.md"')).toBe('docs/"hi"😀.md');
    expect(unquoteGitPath('"a\\303\\274b"')).toBe("aüb");
    expect(unquoteGitPath("plain.ts")).toBe("plain.ts");
  });
});

describe("tree-level helpers", () => {
  it("lists blobs, diffs two commits and reads many files in one process", async () => {
    const r = repo({ "a.ts": "a\n", "dir/b c.ts": "b\n", "gone.ts": "g\n" });
    const base = r.git("rev-parse", "HEAD");
    r.write({ "a.ts": "A\nmore\n", "new.ts": "n\n" });
    r.remove("gone.ts");
    const head = r.commit("change");
    const tree = await lsTree(r.dir, base);
    expect(tree.map((e) => e.path).sort()).toEqual(["a.ts", "dir/b c.ts", "gone.ts"]);
    expect(tree[0]!.oid).toMatch(/^[0-9a-f]{40}$/);
    expect(await diffNameStatus(r.dir, base, head)).toEqual([
      { path: "a.ts", status: "M" },
      { path: "gone.ts", status: "D" },
      { path: "new.ts", status: "A" },
    ]);
    const hunks = await diffTreeHunks(r.dir, base, head, ["a.ts", "new.ts"]);
    expect(hunks.get("a.ts")).toEqual([{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2 }]);
    expect(hunks.get("new.ts")).toEqual([{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1 }]);
    const blobs = await catFileBatch(r.dir, [`${head}:a.ts`, `${base}:dir/b c.ts`, `${head}:gone.ts`]);
    expect(blobs.get(`${head}:a.ts`)?.content).toBe("A\nmore\n");
    expect(blobs.get(`${base}:dir/b c.ts`)?.content).toBe("b\n");
    expect(blobs.get(`${head}:gone.ts`)).toBeNull();
    expect((await catFileBatch(r.dir, [])).size).toBe(0);
  });

  it("reads binary and multi-byte content with correct sizes", async () => {
    const r = repo({ "u.txt": "héllo ✓\n", "z.txt": "after\n" });
    const head = r.git("rev-parse", "HEAD");
    const blobs = await catFileBatch(r.dir, [`${head}:u.txt`, `${head}:z.txt`]);
    expect(blobs.get(`${head}:u.txt`)?.content).toBe("héllo ✓\n");
    expect(blobs.get(`${head}:z.txt`)?.content).toBe("after\n");
  });
});

describe("snapshot racy-clean protection", () => {
  it("sees a same-size edit made in the same second the index was written", async () => {
    const { utimesSync } = await import("node:fs");
    const r = repo({ "a.ts": "1\n2\n3\n" });
    const wt = r.addWorktree("lane");
    // Second-granularity stat checks, as in git builds without nanosecond timestamps.
    wt.git("config", "core.checkStat", "minimal");
    wt.git("config", "core.trustctime", "false");
    const file = join(wt.dir, "a.ts");
    const indexPath = wt.git("rev-parse", "--path-format=absolute", "--git-path", "index");
    const t = new Date(Math.floor(Date.now() / 1000) * 1000 - 10_000);
    utimesSync(file, t, t);
    wt.git("update-index", "--refresh");
    // The entry and the index file share a timestamp, so the entry is "racily clean" and git must re-read it.
    utimesSync(indexPath, t, t);
    writeFileSync(file, "1\nX\n3\n");
    utimesSync(file, t, t);
    const snap = await snapshotWorktree(wt.dir);
    expect(wt.git("show", `${snap.commit}:a.ts`)).toBe("1\nX\n3");
  });
});

describe("coChangedFiles", () => {
  it("counts the files that change together with a path, skipping mass changes and one-offs", async () => {
    // Like most repositories, the first commit adds everything at once, more than maxFiles, so it's skipped too.
    const r = repo({
      "src/auth.ts": "a0",
      "src/session.ts": "s0",
      "src/report.ts": "r0",
      "README.md": "x",
      LICENSE: "l",
      "package.json": "{}",
    });
    const step = (files: Record<string, string>) => {
      r.write(files);
      r.commit("step");
    };
    step({ "src/auth.ts": "a1", "src/session.ts": "s1" });
    step({ "src/auth.ts": "a2", "src/session.ts": "s2", "src/report.ts": "r1" });
    step({ "src/auth.ts": "a3", "src/session.ts": "s3" });
    step({ "src/report.ts": "r2", "README.md": "y" });
    // A mass change (more files than maxFiles) says nothing about what belongs together.
    step(Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`gen/${i}.ts`, "g"])));
    step({
      "src/auth.ts": "a4",
      ...Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`gen/${i}.ts`, "h"])),
    });
    const head = r.git("rev-parse", "HEAD");
    const pairs = await coChangedFiles(r.dir, head, ["src/auth.ts", "src/missing.ts"], { maxFiles: 5 });
    // session changed with auth three times; report only once (below minTimes); the 6-file commit is skipped.
    expect(pairs).toEqual([{ path: "src/auth.ts", with: "src/session.ts", times: 3 }]);
    expect(await coChangedFiles(r.dir, head, [])).toEqual([]);
    // With the default limit (50 files) the first commit counts too.
    expect(await coChangedFiles(r.dir, head, ["src/auth.ts"], { minTimes: 1, perPath: 1 })).toEqual([
      { path: "src/auth.ts", with: "src/session.ts", times: 4 },
    ]);
  });
});
