import { defineProject } from "vitest/config";

// The server runs on real Node sqlite + http; tests spin it up on an ephemeral port per test.
export default defineProject({ test: { name: "server", testTimeout: 60_000, fileParallelism: false } });
