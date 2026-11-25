import { describe, expect, it } from "vitest";
import { makeRepo } from "../fixtures/make-repo.js";

describe("fixture builder", () => {
  it("creates a repo with worktrees and a fake origin", async () => {
    const repo = await makeRepo({ "a.txt": "a\n" });
    try {
      const wt = await repo.addWorktree("moscow");
      expect(wt.branch).toMatch(/^lane\/moscow/);
      await repo.addOrigin();
      expect(await repo.git(["rev-parse", "--verify", "origin/main"])).toMatch(/^[0-9a-f]{40}$/);
      const list = await repo.git(["worktree", "list", "--porcelain"]);
      expect(list).toContain(wt.path);
    } finally {
      await repo.cleanup();
    }
  });
});
