import { defineProject } from "vitest/config";

// One file at a time: the latency tests (hook replay, projection timing) must not share the CPU with each other or
// with the Action bundle test. Vitest otherwise runs files in parallel on cpus - 1 workers, which on a 3-core runner
// put the projection's parsing inside the hook latency window.
export default defineProject({
  test: { name: "e2e", testTimeout: 120_000, hookTimeout: 120_000, fileParallelism: false },
});
