// Entry point of the bundled Action (dist/index.js).
import { run } from "./run.ts";

process.exitCode = await run();
