import { expect } from "vitest";

/**
 * A wall-clock budget (PLAN.md §29: hook p95 < 100 ms; projection < 50 ms). Enforced where CI timing is stable
 * (Linux, and any developer machine); on GitHub's shared macOS and Windows runners, where Node's own start-up
 * varies from about 40 to over 90 ms between runs, CI sets LK_TIMING_ADVISORY=1 and an overrun is reported as a
 * workflow warning instead of a failure (ADR 0028). What the hook loads is pinned separately, on every system.
 */
export function expectWithinBudget(label: string, ms: number, budgetMs: number): void {
  if (process.env.LK_TIMING_ADVISORY === "1") {
    if (ms >= budgetMs)
      console.warn(`::warning title=Latency budget::${label}: ${ms.toFixed(1)} ms, budget ${budgetMs} ms`);
    return;
  }
  expect(ms, label).toBeLessThan(budgetMs);
}
