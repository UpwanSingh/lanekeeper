// Pre-edit projection speed (the hook's core work) on a 2,000-line file. Timing assertions live in the serial E2E
// suite: in the parallel unit run, other projects (workerd, git) compete for the CPU.
import { DEFAULT_CONFIG } from "@lanekeeper/protocol";
import { afterAll, describe, expect, it } from "vitest";
import { computeChangeSet, createChangeContext, projectEdit } from "../../packages/analysis/src/index.ts";
import { makeRepo } from "../fixtures/make-repo.ts";
import { expectWithinBudget } from "../fixtures/timing.ts";

const big = Array.from(
  { length: 400 },
  (_, i) => `export function f${i}(a: number): number {\n  const b = a * ${i};\n  return b + 1;\n}\n`,
).join("\n");
const repo = makeRepo({ "src/big.ts": big });
afterAll(() => repo.cleanup());

describe("pre-edit projection", () => {
  it("projects an edit in a 2,000-line file within the hook budget", async () => {
    const ctx = await createChangeContext(repo.dir, repo.git("rev-parse", "HEAD"), DEFAULT_CONFIG);
    const wt = repo.addWorktree("b");
    const { changeSet } = await computeChangeSet("b", wt.dir, ctx);
    await projectEdit(changeSet, wt.dir, ctx, {
      file: "src/big.ts",
      edits: [{ oldString: "a * 7;", newString: "a * 8;" }],
    });
    // Median of five, each a different edit so no parse is cached.
    const times: number[] = [];
    let projected = changeSet;
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      projected = await projectEdit(changeSet, wt.dir, ctx, {
        file: "src/big.ts",
        edits: [{ oldString: "a * 3;", newString: `a * ${4 + i};` }],
      });
      times.push(performance.now() - start);
    }
    expect(projected.symbolChanges.find((c) => c.symbolId === "ts:src/big.ts#f3")?.changeType).toBe(
      "body_changed",
    );
    expectWithinBudget("projected edit, median of five", times.sort((a, b) => a - b)[2]!, 50);
  });
});
