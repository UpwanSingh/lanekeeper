import { defineProject } from "vitest/config";

export default defineProject({ test: { name: "mcp", testTimeout: 60_000 } });
