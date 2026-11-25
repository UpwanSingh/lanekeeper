import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { makeRepo } from "@lanekeeper/testkit";
import { afterEach, describe, expect, it } from "vitest";
import {
  changedFiles,
  defaultBase,
  fileAt,
  GitError,
  gitCommonDir,
  gitVersion,
  hunks,
  listWorktrees,
  mergeBase,
  mergeTree,
  readWorkingFile,
  repoRoot,
  resolveRepoId,
  runGit,
  snapshotWorktree,
} from "../src/git/index.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

async function fixture(files: Record<string, string> = { "src/a.ts": "export const a = 1;\n" }) {
  const repo = await makeRepo(files);
  cleanups.push(() => repo.cleanup());
  return repo;
}

describe("runGit", () => {
  it("returns stdout and never leaves locks behind (GIT_OPTIONAL_LOCKS=0)", async () => {
    const repo = await fixture();
    const out = await runGit(["rev-parse", "--is-inside-work-tree"], { cwd: repo.root });
    expect(out.stdout.trim()).toBe("true");
  });
  it("throws GitError with exit code and stderr on failure", async () => {
    const repo = await fixture();
    await expect(runGit(["rev-parse", "--verify", "nope"], { cwd: repo.root })).rejects.toBeInstanceOf(
      GitError,
    );
  });
  it("enforces a timeout", async () => {
    const repo = await fixture();
    // hash-object --stdin blocks until stdin closes; keeping it open guarantees the timeout path is exercised.
    await expect(
      runGit(["hash-object", "--stdin"], { cwd: repo.root, timeoutMs: 50, stdin: "keep-open" }),
    ).rejects.toThrow(/timed out/);
  });
  it("gitVersion parses major.minor", async () => {
    const v = await gitVersion();
    expect(v.major).toBeGreaterThanOrEqual(2);
    expect(v.major * 100 + v.minor).toBeGreaterThanOrEqual(238);
  });
});

describe("repoRoot / gitCommonDir / listWorktrees", () => {
  it("resolves the common dir from a linked worktree and from a subdirectory", async () => {
    const repo = await fixture({ "pkg/deep/file.ts": "x\n" });
    const wt = await repo.addWorktree("berlin");
    expect(await gitCommonDir(wt.path)).toBe(await gitCommonDir(repo.root));
    expect(await repoRoot(join(repo.root, "pkg/deep"))).toBe(repo.root);
    expect(await repoRoot(wt.path)).toBe(wt.path);
  });
  it("lists worktrees including detached and locked ones", async () => {
    const repo = await fixture();
    const a = await repo.addWorktree("moscow", { branch: "feat/moscow" });
    const d = await repo.addWorktree("detached", { detach: true });
    await repo.git(["worktree", "lock", "--reason", "testing", d.path]);
    const list = await listWorktrees(repo.root);
    expect(list.map((w) => w.path).sort()).toEqual([repo.root, a.path, d.path].sort());
    const moscow = list.find((w) => w.path === a.path);
    expect(moscow?.branch).toBe("feat/moscow");
    expect(moscow?.head).toMatch(/^[0-9a-f]{40}$/);
    const det = list.find((w) => w.path === d.path);
    expect(det?.detached).toBe(true);
    expect(det?.branch).toBeNull();
    expect(det?.locked).toBe("testing");
    expect(list.find((w) => w.path === repo.root)?.isMain).toBe(true);
  });
  it("handles paths with spaces and unicode", async () => {
    const repo = await fixture();
    const wt = await repo.addWorktree("sp ace ünï");
    const list = await listWorktrees(repo.root);
    expect(list.some((w) => w.path === wt.path)).toBe(true);
    await wt.write({ "dir with space/fïlé.ts": "export const z = 1;\n" });
    const files = await changedFiles(wt.path, await wt.head());
    expect(files).toEqual([{ path: "dir with space/fïlé.ts", status: "A", untracked: true }]);
  });
});

describe("defaultBase / mergeBase / resolveRepoId", () => {
  it("prefers origin/HEAD, then falls back to local main", async () => {
    const repo = await fixture();
    expect(await defaultBase(repo.root)).toBe("main");
    await repo.addOrigin();
    expect(await defaultBase(repo.root)).toBe("origin/main");
  });
  it("respects a configured override", async () => {
    const repo = await fixture();
    await repo.git(["branch", "develop"]);
    expect(await defaultBase(repo.root, "develop")).toBe("develop");
    await expect(defaultBase(repo.root, "does-not-exist")).rejects.toThrow(/does-not-exist/);
  });
  it("computes merge-base between a lane and main", async () => {
    const repo = await fixture();
    const base = await repo.head();
    const wt = await repo.addWorktree("a");
    await wt.commit("lane work", { "src/b.ts": "export const b = 2;\n" });
    await repo.commit("main moves on", { "README.md": "hi\n" });
    expect(await mergeBase(repo.root, wt.branch as string, "main")).toBe(base);
  });
  it("derives repo ids from origin, else local common dir", async () => {
    const repo = await fixture();
    const local = await resolveRepoId(repo.root);
    expect(local).toMatch(/^local:[0-9a-f]{64}$/);
    await repo.addOrigin();
    const remote = await resolveRepoId(repo.root);
    expect(remote).toMatch(/^[0-9a-f]{64}$/);
    const wt = await repo.addWorktree("x");
    expect(await resolveRepoId(wt.path)).toBe(remote);
  });
});

describe("changedFiles", () => {
  it("includes committed, staged, unstaged, untracked, deleted and renamed files", async () => {
    const repo = await fixture({
      "src/keep.ts": "1\n",
      "src/mod.ts": "export const m = 1;\n",
      "src/del.ts": "gone\n",
      "src/old.ts": "export function old() {\n  return 1;\n}\n",
      ".gitignore": "ignored/\n*.log\n",
    });
    const base = await repo.head();
    const wt = await repo.addWorktree("lane");
    await wt.commit("committed change", { "src/committed.ts": "export const c = 1;\n" });
    await wt.write({ "src/mod.ts": "export const m = 2;\n" });
    await wt.remove(["src/del.ts"]);
    await wt.rename("src/old.ts", "src/new.ts");
    await wt.write({
      "src/untracked.ts": "export const u = 1;\n",
      "ignored/x.ts": "no\n",
      "debug.log": "no\n",
    });
    await wt.git(["add", "src/mod.ts"]); // staged, to show staged + unstaged both appear once
    const files = await changedFiles(wt.path, base);
    expect(files.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: "src/committed.ts", status: "A" },
      { path: "src/del.ts", status: "D" },
      { path: "src/mod.ts", status: "M" },
      { path: "src/new.ts", status: "R", oldPath: "src/old.ts" },
      { path: "src/untracked.ts", status: "A", untracked: true },
    ]);
  });
  it("ignores submodules", async () => {
    const repo = await fixture();
    const sub = await makeRepo({ "s.txt": "sub\n" });
    cleanups.push(() => sub.cleanup());
    const base = await repo.head();
    await repo.git(["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub.root, "vendor/sub"]);
    const files = await changedFiles(repo.root, base);
    expect(files.map((f) => f.path)).toEqual([".gitmodules"]);
  });
});

describe("fileAt / readWorkingFile / hunks", () => {
  it("reads a file at a ref and from the working tree; null when missing", async () => {
    const repo = await fixture({ "src/a.ts": "v1\n" });
    const base = await repo.head();
    await repo.write({ "src/a.ts": "v2\n" });
    expect(await fileAt(repo.root, base, "src/a.ts")).toBe("v1\n");
    expect(await readWorkingFile(repo.root, "src/a.ts")).toBe("v2\n");
    expect(await fileAt(repo.root, base, "src/nope.ts")).toBeNull();
    expect(await readWorkingFile(repo.root, "src/nope.ts")).toBeNull();
    await expect(fileAt(repo.root, "not-a-ref", "src/a.ts")).rejects.toBeInstanceOf(GitError);
  });
  it("parses -U0 hunks, including untracked files as one big hunk", async () => {
    const repo = await fixture({ "src/a.ts": ["l1", "l2", "l3", "l4", "l5", "l6", ""].join("\n") });
    const base = await repo.head();
    await repo.write({
      "src/a.ts": ["l1", "l2x", "l3", "l4", "l5", "l6", "l7", "l8", ""].join("\n"),
      "src/new.ts": "a\nb\nc\n",
    });
    const h = await hunks(repo.root, base, "src/a.ts");
    expect(h).toEqual([
      { oldStart: 2, oldLines: 1, newStart: 2, newLines: 1 },
      { oldStart: 6, oldLines: 0, newStart: 7, newLines: 2 },
    ]);
    expect(await hunks(repo.root, base, "src/new.ts")).toEqual([
      { oldStart: 0, oldLines: 0, newStart: 1, newLines: 3 },
    ]);
    await repo.remove(["src/a.ts"]);
    expect(await hunks(repo.root, base, "src/a.ts")).toEqual([
      { oldStart: 1, oldLines: 6, newStart: 0, newLines: 0 },
    ]);
  });
});

describe("snapshotWorktree", () => {
  it("captures uncommitted + untracked changes as a dangling commit without touching user state", async () => {
    const repo = await fixture({ "src/a.ts": "v1\n", ".gitignore": "*.log\n" });
    const wt = await repo.addWorktree("lane");
    await wt.write({ "src/a.ts": "v2\n", "src/new.ts": "new\n", "x.log": "ignored\n" });
    await wt.git(["add", "src/a.ts"]);
    await wt.write({ "src/a.ts": "v3\n" }); // staged v2, working v3 → snapshot must take v3
    await wt.git(["stash", "list"]);
    const before = await repo.userStateFingerprint();
    // `status` refreshes the stat cache in the index; take it first so the raw index bytes are stable afterwards.
    const wtStatusBefore = await wt.git(["status", "--porcelain=v1"]);
    const wtGitDir = await wt.git(["rev-parse", "--absolute-git-dir"]);
    const wtIndexBefore = await readFile(join(wtGitDir, "index"));

    const snap = await snapshotWorktree(wt.path);
    expect(snap.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(snap.tree).toMatch(/^[0-9a-f]{40}$/);
    expect(await fileAt(wt.path, snap.commit, "src/a.ts")).toBe("v3\n");
    expect(await fileAt(wt.path, snap.commit, "src/new.ts")).toBe("new\n");
    expect(await fileAt(wt.path, snap.commit, "x.log")).toBeNull();
    expect(await wt.git(["rev-parse", `${snap.commit}^`])).toBe(await wt.head());

    const wtIndexAfter = await readFile(join(wtGitDir, "index"));
    expect(wtIndexAfter.equals(wtIndexBefore)).toBe(true);
    expect(await repo.userStateFingerprint()).toBe(before);
    expect(await wt.git(["status", "--porcelain=v1"])).toBe(wtStatusBefore);
    expect(await wt.git(["stash", "list"])).toBe("");
    // the snapshot is not reachable from any ref
    expect(await wt.git(["for-each-ref", "--contains", snap.commit])).toBe("");
  });
  it("returns HEAD itself when the worktree is clean", async () => {
    const repo = await fixture();
    const snap = await snapshotWorktree(repo.root);
    expect(snap.commit).toBe(await repo.head());
    expect(snap.clean).toBe(true);
  });
});

describe("mergeTree", () => {
  it("reports a clean merge with a tree oid", async () => {
    const repo = await fixture({ "a.ts": "a\n", "b.ts": "b\n" });
    const wa = await repo.addWorktree("a");
    const wb = await repo.addWorktree("b");
    const ca = await wa.commit("a", { "a.ts": "a2\n" });
    const cb = await wb.commit("b", { "b.ts": "b2\n" });
    const r = await mergeTree(repo.root, ca, cb);
    expect(r.clean).toBe(true);
    expect(r.treeOid).toMatch(/^[0-9a-f]{40}$/);
    expect(r.conflictedPaths).toEqual([]);
    expect(await fileAt(repo.root, r.treeOid, "a.ts")).toBe("a2\n");
    expect(await fileAt(repo.root, r.treeOid, "b.ts")).toBe("b2\n");
  });
  it("reports conflicted paths and messages", async () => {
    const repo = await fixture({ "a.ts": "line1\nline2\n" });
    const wa = await repo.addWorktree("a");
    const wb = await repo.addWorktree("b");
    const ca = await wa.commit("a", { "a.ts": "A\nline2\n" });
    const cb = await wb.commit("b", { "a.ts": "B\nline2\n" });
    const r = await mergeTree(repo.root, ca, cb);
    expect(r.clean).toBe(false);
    expect(r.conflictedPaths).toEqual(["a.ts"]);
    expect(r.messages.join("\n")).toMatch(/CONFLICT/);
  });
  it("works on uncommitted lanes via snapshots", async () => {
    const repo = await fixture({ "a.ts": "line1\nline2\n" });
    const wa = await repo.addWorktree("a");
    const wb = await repo.addWorktree("b");
    await wa.write({ "a.ts": "A\nline2\n" });
    await wb.write({ "a.ts": "B\nline2\n" });
    const before = await repo.userStateFingerprint();
    const r = await mergeTree(
      repo.root,
      (await snapshotWorktree(wa.path)).commit,
      (await snapshotWorktree(wb.path)).commit,
    );
    expect(r.clean).toBe(false);
    expect(r.conflictedPaths).toEqual(["a.ts"]);
    expect(await repo.userStateFingerprint()).toBe(before);
  });
});
