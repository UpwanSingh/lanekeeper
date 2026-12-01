// `pnpm bench`: runs every scenario, writes bench/REPORT.md, exits 1 when a gate fails.
import { writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { aggregate, gateFailures, renderReport } from "./metrics.ts";
import { loadPlanTasks } from "./plan.ts";
import { loadScenarios, runScenario, type ScenarioResult } from "./runner.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const only = process.argv[2];
const scenarios = loadScenarios(`${root}/scenarios`).filter((s) => !only || s.id.includes(only));
const planTasks = loadPlanTasks(`${root}/plan-tasks.yml`);
const results: ScenarioResult[] = [];
let next = 0;
const workers = Array.from({ length: Math.max(1, Math.min(8, availableParallelism() - 1)) }, async () => {
  while (next < scenarios.length) {
    const s = scenarios[next++]!;
    const r = await runScenario(s, planTasks[s.id]);
    results.push(r);
    const ok = !r.error && r.missing.length === 0 && r.unexpected.length === 0;
    process.stdout.write(
      `${ok ? "✓" : "✗"} ${r.id} (${r.ms} ms)${ok ? "" : ` — missing ${r.missing.length}, unexpected ${r.unexpected.length}${r.error ? `, error: ${r.error}` : ""}`}\n`,
    );
  }
});
await Promise.all(workers);
results.sort((a, b) => (a.id < b.id ? -1 : 1));
const metrics = aggregate(results);
if (!only)
  writeFileSync(`${root}/REPORT.md`, renderReport(metrics, results, new Date().toISOString().slice(0, 10)));
const failures = gateFailures(metrics);
process.stdout.write(
  `\n${metrics.scenarios} scenarios. ${failures.length ? `GATES FAILED: ${failures.join("; ")}` : "Gates passed."}\n`,
);
process.exitCode = failures.length && !only ? 1 : 0;
