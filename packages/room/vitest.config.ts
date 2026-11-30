import { defineProject } from "vitest/config";

// The randomized recompute checks take about a second each here; on the Windows CI runner, with the other packages'
// tests running in parallel, one took 5.5 s. Nothing else about the tests changes.
const win = process.platform === "win32";
export default defineProject({
  test: {
    name: "room",
    ...(win ? { testTimeout: 30_000 } : {}),
    coverage: {
      provider: "v8",
      include: ["src/**"],
      thresholds: { branches: 95, functions: 100, lines: 100, statements: 100 },
    },
  },
});
