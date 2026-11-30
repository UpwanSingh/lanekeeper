import { defineProject } from "vitest/config";

// Opening SQLite and running migrations takes well under a second here; on the Windows CI runner, with the other
// packages' tests running in parallel, the first open once took over 5 s. Nothing else about the tests changes.
const win = process.platform === "win32";
export default defineProject({ test: { name: "store", ...(win ? { testTimeout: 30_000 } : {}) } });
