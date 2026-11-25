import { defineProject } from "vitest/config";

export default defineProject({ test: { name: "bench", testTimeout: 60_000 } });
