import { defineProject } from "vitest/config";

// Each test spawns the MCP server and a daemon, and afterEach spawns `lk daemon stop` and waits for the database
// to be released. On the Windows CI runner that clean-up alone can pass vitest's 10 s hook limit.
const win = process.platform === "win32";
export default defineProject({
  test: { name: "mcp", testTimeout: win ? 180_000 : 60_000, hookTimeout: win ? 60_000 : 10_000 },
});
