#!/usr/bin/env node
// Entry point. `lanekeeper hook …` runs on every agent tool call, so it loads only the small standalone hook
// bundle (dist/hook.js); every other command loads the full CLI.
import { existsSync } from "node:fs";

const argv = process.argv.slice(2);
if (argv[0] === "hook") {
  const bundled = new URL("./hook.js", import.meta.url);
  const { runHook } = existsSync(bundled)
    ? ((await import(bundled.href)) as typeof import("./hook.ts"))
    : await import("./hook.ts");
  process.exitCode = await runHook(argv.slice(1));
} else {
  const { main } = await import("./main.ts");
  process.exitCode = await main(argv);
}
