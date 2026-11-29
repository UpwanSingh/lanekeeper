import { defineProject } from "vitest/config";

// Every test spawns the CLI, and most start a daemon. The Windows CI runner takes about ten times as long for
// that (the first `lk status` there runs 17 s), so it gets room; nothing else about the tests changes.
const win = process.platform === "win32";
export default defineProject({
  test: { name: "cli", testTimeout: win ? 180_000 : 60_000, hookTimeout: win ? 60_000 : 10_000 },
});
