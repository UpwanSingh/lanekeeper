import { defineConfig } from "vitest/config";

// End-to-end tests (built binary, latency budgets) run separately via `pnpm test:e2e` so the parallel unit
// suite can't skew their timings.
export default defineConfig({
  test: {
    projects: ["packages/*/vitest.config.ts", "apps/*/vitest.config.ts", "bench/vitest.config.ts"],
  },
});
