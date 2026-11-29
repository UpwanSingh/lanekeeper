import { defineProject } from "vitest/config";

// The Worker runs in workerd through wrangler's test harness; tests talk to it over HTTP and WebSockets. The CLI
// test spawns `lk` about fifteen times and starts daemons; the Windows CI runner takes several seconds per spawn,
// so it gets a longer test timeout there. Nothing about the tests changes.
const win = process.platform === "win32";
export default defineProject({
  test: { name: "cloud", testTimeout: win ? 180_000 : 60_000, hookTimeout: 120_000, fileParallelism: false },
});
