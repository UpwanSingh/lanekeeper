import { defineProject } from "vitest/config";

// The Worker runs in workerd through wrangler's test harness; tests talk to it over HTTP and WebSockets.
export default defineProject({
  test: { name: "cloud", testTimeout: 60_000, hookTimeout: 120_000, fileParallelism: false },
});
