import { defineProject } from "vitest/config";

// The flow test builds the dashboard and drives it in Chromium against the Worker in workerd.
export default defineProject({ test: { name: "dashboard", testTimeout: 120_000, hookTimeout: 180_000 } });
