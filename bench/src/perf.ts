// `pnpm perf`: performance budgets from PLAN.md §29 on a synthetic 10k-file repository. Writes bench/PERF.md
// and exits 1 when a budget is missed. The hook end-to-end budget is measured by `pnpm perf:hook` (M6).
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Engine } from "@lanekeeper/daemon";
import { makeRepo } from "../../e2e/fixtures/make-repo.ts";
import { syntheticFiles } from "../../e2e/fixtures/synthetic.ts";

const COUNT = Number(process.env.LK_PERF_FILES ?? 10_000);
export const BUDGETS = {
  initialIndexMs: 15_000,
  laneRecomputeMs: 300,
  checkEditP95Ms: 40,
  rssMb: 250,
} as const;

function p95(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!;
}

const files = Object.fromEntries(syntheticFiles(COUNT).map((f) => [f.path, f.content]));
const repo = makeRepo(files);
const moscow = repo.addWorktree("moscow");
const berlin = repo.addWorktree("berlin");
const target = Object.keys(files).find((p) => p.endsWith(".ts"))!;

let engine: Engine | null = null;
try {
  let t = performance.now();
  engine = await Engine.open({ repoRoot: repo.dir, machineId: "perf" });
  await engine.refresh();
  const initialIndexMs = performance.now() - t;

  // One-file edit in a lane, then the recompute the watcher would trigger.
  moscow.write({ [target]: `${files[target]}\nexport function added(): number {\n  return 1;\n}\n` });
  const lane = engine.laneFor(moscow.dir)!;
  const recompute: number[] = [];
  for (let i = 0; i < 5; i++) {
    moscow.write({ [target]: `${files[target]}\nexport function added(): number {\n  return ${i};\n}\n` });
    t = performance.now();
    await engine.refresh([lane.id]);
    recompute.push(performance.now() - t);
  }

  // A failed refresh is logged and skipped by the engine; make sure the timed work really happened.
  const measured = engine.status().lanes.find((l) => l.id === lane.id);
  if (!measured?.changedFiles)
    throw new Error("lane recompute produced no change set; timings would be meaningless");

  const edit = {
    file: `${berlin.dir}/${target}`,
    edits: [{ oldString: "return a * b", newString: "return a * b * 2" }],
  };
  for (let i = 0; i < 5; i++) await engine.checkEdit({ cwd: berlin.dir, edit });
  const checks: number[] = [];
  for (let i = 0; i < 60; i++) {
    t = performance.now();
    await engine.checkEdit({ cwd: berlin.dir, edit });
    checks.push(performance.now() - t);
  }
  globalThis.gc?.();
  const rssMb = process.memoryUsage().rss / 1024 / 1024;

  const results = {
    files: COUNT,
    initialIndexMs: Math.round(initialIndexMs),
    laneRecomputeMs: Math.round(p95(recompute)),
    checkEditP95Ms: Math.round(p95(checks) * 10) / 10,
    rssMb: Math.round(rssMb),
  };
  const rows = (Object.keys(BUDGETS) as (keyof typeof BUDGETS)[]).map((k) => ({
    metric: k,
    value: results[k],
    budget: BUDGETS[k],
    ok: results[k] <= BUDGETS[k],
  }));
  const failed = rows.filter((r) => !r.ok);
  const report = [
    "# Performance report",
    "",
    `Generated ${new Date().toISOString().slice(0, 10)} by \`pnpm perf\` on ${process.platform}/${process.arch}, Node ${process.versions.node}, ${COUNT} synthetic files (70% TS, 20% Python, 10% TSX).`,
    "Measured in-process (engine without the socket); the hook end-to-end budget is measured separately.",
    "",
    "| metric | value | budget | |",
    "|---|---:|---:|---|",
    ...rows.map((r) => `| ${r.metric} | ${r.value} | ${r.budget} | ${r.ok ? "ok" : "**over**"} |`),
    "",
  ].join("\n");
  writeFileSync(fileURLToPath(new URL("../PERF.md", import.meta.url)), report);
  process.stdout.write(
    `${JSON.stringify(results)}\n${failed.length ? `OVER BUDGET: ${failed.map((r) => r.metric).join(", ")}` : "All budgets met."}\n`,
  );
  process.exitCode = failed.length ? 1 : 0;
} finally {
  engine?.close();
  repo.cleanup();
}
