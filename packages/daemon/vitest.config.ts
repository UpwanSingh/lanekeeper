import { defineProject } from "vitest/config";

export default defineProject({ test: { name: "daemon", testTimeout: 30_000 } });
