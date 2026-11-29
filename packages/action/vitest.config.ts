import { defineProject } from "vitest/config";

export default defineProject({ test: { name: "action", testTimeout: 120_000 } });
