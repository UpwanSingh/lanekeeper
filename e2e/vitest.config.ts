import { defineProject } from "vitest/config";

export default defineProject({ test: { name: "e2e", testTimeout: 120_000, hookTimeout: 120_000 } });
