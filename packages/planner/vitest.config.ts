import { defineProject } from "vitest/config";

export default defineProject({
  test: {
    name: "planner",
    coverage: {
      provider: "v8",
      include: ["src/**"],
      thresholds: { branches: 100, functions: 100, lines: 100, statements: 100 },
    },
  },
});
